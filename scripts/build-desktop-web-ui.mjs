#!/usr/bin/env node
// Builds the desktop dev web UI bundle (`target/desktop-nsh/web/OpenBitFun`)
// from `src/nsh-ui/WebApp.tsx` and writes its `ui-bundle.json` manifest.
//
// In development builds (`pnpm run desktop:dev` / `desktop-nsh:build`), the
// native desktop serves `target/desktop-nsh/web/OpenBitFun` to browsers over
// OBP (`src/apps/desktop/src/backend_protocol/ws/mod.rs`). Running this step
// inside `desktop-nsh:build` keeps the web UI bundle in lockstep with the
// native bundle (`target/desktop-nsh/nsh`), while skipping the ~14s repackage
// whenever `src/nsh-ui` inputs have not changed.
//
// Staging into a clean sibling directory and swapping atomically ensures:
//   1. No stale hashed assets from older builds leak into `ui-bundle.json`.
//   2. A running dev desktop process (`UiBundleSource::current`) never observes
//      a half-written directory and immediately reloads the new `bundleId`.
//
// Usage: node scripts/build-desktop-web-ui.mjs [--force] [--out <dir>]
// Set OPENBITFUN_DESKTOP_WEB_UI=off to skip in local workflows.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webRuntimeEnv, webRuntimeEnvAsync } from './nsh-motion-runtime.mjs';
import { findMatchingNsh, NSH_VERSION, NSH_WEB_ASSET, parseNshVersion } from './ci/install-nsh.mjs';
import { MANIFEST_FILE, readUiBundleManifest, writeUiBundleManifest } from './write-ui-bundle-manifest.mjs';
import { prepareFigureMapAssets, prepareFigureRendererAsset, preparePdfRendererAsset, prepareWhiteboardRendererAsset } from './sync-nsh-vendor-assets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT_DIR = path.join(ROOT, 'target', 'desktop-nsh', 'web');
const STAMP_FILE = '.build-stamp.json';
const STAMP_SCHEMA = 1;
const SKIP_DIRS = new Set(['.nsh', 'node_modules', 'test']);

export function resolveNshEnvironment(
  env = process.env,
  home = homedir(),
  { find = findMatchingNsh, platform = process.platform } = {},
) {
  const defaultDir = env.OPENBITFUN_NSH_DIR || path.join(home, '.nsh');
  const matched = find({ dir: defaultDir, env, platform });
  const preferredBin = matched?.bin ?? path.join(defaultDir, 'bin');
  const currentPath = env.PATH ?? env.Path ?? '';
  const sep = platform === 'win32' ? ';' : ':';
  const segments = currentPath.split(sep).filter(Boolean);
  if (!matched && !existsSync(preferredBin)) {
    return { ...env };
  }
  const normalize = (entry) => (platform === 'win32' ? path.resolve(entry).toLowerCase() : path.resolve(entry));
  const target = normalize(preferredBin);
  if (segments.length > 0) {
    try {
      if (normalize(segments[0]) === target) {
        return { ...env };
      }
    } catch {
      // Fall through and prepend preferredBin.
    }
  }
  const rest = segments.filter((entry) => {
    try {
      return normalize(entry) !== target;
    } catch {
      return true;
    }
  });
  const nextPath = [preferredBin, ...rest].join(sep);
  return {
    ...env,
    PATH: nextPath,
    ...(env.Path !== undefined ? { Path: nextPath } : {}),
  };
}

export function readNshVersion(env = process.env) {
  const result = spawnSync('nsh', ['--version'], {
    encoding: 'utf8',
    env,
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  return parseNshVersion(result.stdout)?.slice(1) ?? 'unknown';
}

function isIgnoredSourceEntry(name, isDirectory, skipDirs = SKIP_DIRS) {
  if (name.startsWith('.')) return true;
  if (isDirectory) return skipDirs.has(name);
  return /\.test\.[^.]+$/i.test(name);
}

export function collectSourceFiles(dir, prefix = '', out = [], skipDirs = SKIP_DIRS) {
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (isIgnoredSourceEntry(entry.name, entry.isDirectory(), skipDirs)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, relative, out, skipDirs);
    } else if (entry.isFile()) {
      out.push({ relative, full });
    }
  }
  return out;
}

/**
 * Deterministic content fingerprint over the NSH UI, shared controls, atlas runtime and locale contract,
 * `package.json`'s `version`, `scripts/write-ui-bundle-manifest.mjs`, and the
 * active NSH CLI version.
 */
export function computeDesktopWebSourceFingerprint({
  rootDir = ROOT,
  nshVersion = 'unknown',
  product = undefined,
} = {}) {
  const hash = createHash('sha256');
  const pkgPath = path.join(rootDir, 'package.json');
  const version = existsSync(pkgPath) ? String(JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '0.0.0') : '0.0.0';
  hash.update(`schema:${STAMP_SCHEMA}\nversion:${version}\nnsh:${nshVersion}\n`);
  hash.update(`web:${NSH_WEB_ASSET.sha256}\n`);
  if (product && product !== 'openbitfun') {
    hash.update(`product:${product}\n`);
  }

  const manifestWriterPath = path.join(rootDir, 'scripts', 'write-ui-bundle-manifest.mjs');
  if (existsSync(manifestWriterPath)) {
    hash.update('file:scripts/write-ui-bundle-manifest.mjs\0');
    hash.update(readFileSync(manifestWriterPath));
    hash.update('\0');
  }

  const runtimePatches = ['web.patch'];
  for (const file of ['scripts/nsh-motion-runtime.mjs', ...runtimePatches.map(name => `patches/nsh-${NSH_VERSION.slice(1)}/${name}`)]) {
    if (existsSync(path.join(rootDir, file))) hash.update(readFileSync(path.join(rootDir, file)));
  }
  for (const source of ['src/nsh-ui', 'src/shared/visualize', 'design-system/packages/nsh-ui']) {
    for (const entry of collectSourceFiles(path.join(rootDir, source))) {
      hash.update(`file:${source}/${entry.relative}\0`);
      hash.update(readFileSync(entry.full));
      hash.update('\0');
    }
  }
  for (const contract of ['src/shared/i18n/contract/locales.json', 'src/shared/ai-provider-catalog/new-model-defaults.json']) {
    if (!existsSync(path.join(rootDir, contract))) continue;
    hash.update(`file:${contract}\0`);
    hash.update(readFileSync(path.join(rootDir, contract)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function desktopWebUiDisabled(env) {
  return ['off', '0', 'false'].includes(String(env.OPENBITFUN_DESKTOP_WEB_UI ?? '').trim().toLowerCase());
}

export function planDesktopWebBuild({
  outDir = DEFAULT_OUT_DIR,
  fingerprint,
  force = false,
  env = process.env,
} = {}) {
  if (desktopWebUiDisabled(env)) {
    return { shouldBuild: false, reason: 'disabled via OPENBITFUN_DESKTOP_WEB_UI=off', bundleId: null };
  }
  if (force) {
    return { shouldBuild: true, reason: 'forced rebuild (--force)', bundleId: null };
  }
  const stampPath = path.join(outDir, STAMP_FILE);
  if (!existsSync(stampPath)) {
    return { shouldBuild: true, reason: 'missing build stamp', bundleId: null };
  }
  let stamp;
  try {
    stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  } catch {
    return { shouldBuild: true, reason: 'unreadable build stamp', bundleId: null };
  }
  if (stamp?.schema !== STAMP_SCHEMA || stamp?.fingerprint !== fingerprint || typeof stamp?.bundleDirName !== 'string') {
    return { shouldBuild: true, reason: 'web UI sources changed', bundleId: null };
  }
  const bundleDir = path.join(outDir, stamp.bundleDirName);
  if (!existsSync(path.join(bundleDir, 'index.html')) || !existsSync(path.join(bundleDir, MANIFEST_FILE))) {
    return { shouldBuild: true, reason: 'web bundle output incomplete', bundleId: null };
  }
  try {
    const { bundleId } = readUiBundleManifest(bundleDir);
    if (bundleId !== stamp.bundleId) {
      return { shouldBuild: true, reason: 'web bundle manifest drifted', bundleId: null };
    }
    return { shouldBuild: false, reason: 'up to date', bundleId };
  } catch {
    return { shouldBuild: true, reason: 'invalid web bundle manifest', bundleId: null };
  }
}

// A LAN tab that opened before a background rebuild still imports the previous
// scene URLs. Carry only that generation of verified lazy chunks, after writing
// the new manifest so they never enter its bundle id or the next refresh.
function retainPreviousDevChunks(previousDir, stagedDir, nextManifest) {
  let previous;
  try {
    previous = readUiBundleManifest(previousDir).manifest;
  } catch {
    // A corrupt or incomplete bundle must not block a clean rebuild.
    return;
  }
  if (previous.product !== nextManifest.product) return;
  for (const file of previous.files) {
    if (file.boot || !/^[a-zA-Z0-9_-]+\.[0-9a-f]{10}\.js$/.test(file.path)) continue;
    const target = path.join(stagedDir, file.path);
    if (!existsSync(target)) copyFileSync(path.join(previousDir, file.path), target);
  }
}

export function swapBundleDirectory(stagedBundleDir, targetOutDir, { devManifest } = {}) {
  const bundleDirName = path.basename(stagedBundleDir);
  const finalBundleDir = path.join(targetOutDir, bundleDirName);
  const backupDir = path.join(targetOutDir, `.${bundleDirName}.prev-${process.pid}-${Date.now()}`);
  mkdirSync(targetOutDir, { recursive: true });
  const hadExisting = existsSync(finalBundleDir);
  if (hadExisting) {
    if (devManifest) retainPreviousDevChunks(finalBundleDir, stagedBundleDir, devManifest);
    renameSync(finalBundleDir, backupDir);
  }
  try {
    renameSync(stagedBundleDir, finalBundleDir);
  } catch (error) {
    if (hadExisting && !existsSync(finalBundleDir) && existsSync(backupDir)) {
      renameSync(backupDir, finalBundleDir);
    }
    throw error;
  }
  if (hadExisting) {
    rmSync(backupDir, { recursive: true, force: true });
  }
  return { bundleDirName, finalBundleDir };
}

function prepareDesktopRendererAssets(rootDir) {
  if (rootDir === ROOT) {
    prepareWhiteboardRendererAsset();
    preparePdfRendererAsset();
    prepareFigureRendererAsset();
    prepareFigureMapAssets();
  }
}

function finalizeStagedWebBundle({ rootDir, outDir, stagingDir, fingerprint, nsh, product }) {
  const { bundleDir: stagedBundleDir, bundleId, manifest } = writeUiBundleManifest(stagingDir, {
    nsh,
    ...(product ? { product } : {}),
  });
  const { bundleDirName, finalBundleDir } = swapBundleDirectory(stagedBundleDir, outDir, {
    devManifest: path.resolve(outDir) === DEFAULT_OUT_DIR ? manifest : undefined,
  });
  writeFileSync(
    path.join(outDir, STAMP_FILE),
    `${JSON.stringify({ schema: STAMP_SCHEMA, fingerprint, bundleDirName, bundleId, nsh, ...(product ? { product } : {}) }, null, 2)}\n`,
  );
  console.log(`[desktop-web] Ready: ${path.relative(rootDir, finalBundleDir)} (bundleId ${bundleId})`);
  return { built: true, bundleId, bundleDir: finalBundleDir };
}

function prepareWebBuild({ rootDir, outDir, force, product, env }) {
  if (desktopWebUiDisabled(env)) {
    const { reason } = planDesktopWebBuild({ env });
    console.log(`[desktop-web] Web UI bundle ${reason}`);
    return { result: { built: false, bundleId: null, bundleDir: null, reason } };
  }
  const nshEnv = resolveNshEnvironment(env);
  const nsh = readNshVersion(nshEnv);
  prepareDesktopRendererAssets(rootDir);
  const fingerprint = computeDesktopWebSourceFingerprint({ rootDir, nshVersion: nsh, product });
  const plan = planDesktopWebBuild({ outDir, fingerprint, force, env: nshEnv });
  if (!plan.shouldBuild) {
    const stampPath = path.join(outDir, STAMP_FILE);
    const bundleDirName = JSON.parse(readFileSync(stampPath, 'utf8')).bundleDirName;
    console.log(`[desktop-web] Web UI bundle ${plan.reason}${plan.bundleId ? ` (bundleId ${plan.bundleId})` : ''}`);
    return {
      result: { built: false, bundleId: plan.bundleId, bundleDir: path.join(outDir, bundleDirName), reason: plan.reason },
    };
  }

  console.log(`[desktop-web] Building web UI bundle (${plan.reason})...`);
  return { nshEnv, nsh, fingerprint };
}

export function buildDesktopWebUi({
  rootDir = ROOT,
  outDir = DEFAULT_OUT_DIR,
  force = false,
  product = undefined,
  env = process.env,
} = {}) {
  const { result, nshEnv, nsh, fingerprint } = prepareWebBuild({ rootDir, outDir, force, product, env });
  if (result) return result;
  const stagingDir = `${outDir}.staging-${process.pid}-${Date.now()}`;
  rmSync(stagingDir, { recursive: true, force: true });
  try {
    const built = spawnSync('nsh', ['package', 'src/nsh-ui/WebApp.tsx', '--target', 'web', '-o', stagingDir], {
      cwd: rootDir,
      stdio: 'inherit',
      env: webRuntimeEnv(nshEnv),
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    if (built.error || built.status !== 0) {
      throw new Error(
        `nsh package src/nsh-ui/WebApp.tsx --target web failed (${built.error?.message ?? `status ${built.status ?? 'unknown'}`})`,
      );
    }
    return finalizeStagedWebBundle({ rootDir, outDir, stagingDir, fingerprint, nsh, product });
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

function verifyPrebuiltWebBundle(outDir) {
  const stampPath = path.join(outDir, STAMP_FILE);
  if (!existsSync(stampPath)) {
    throw new Error(`OPENBITFUN_PREBUILT_UI=1 requires a prebuilt web UI stamp at ${stampPath}`);
  }
  const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  if (stamp?.schema !== STAMP_SCHEMA || typeof stamp?.bundleDirName !== 'string' || !stamp.bundleId) {
    throw new Error(`Prebuilt web UI stamp at ${stampPath} is invalid`);
  }
  const bundleDir = path.join(outDir, stamp.bundleDirName);
  if (!existsSync(path.join(bundleDir, 'index.html')) || !existsSync(path.join(bundleDir, MANIFEST_FILE))) {
    throw new Error(`Prebuilt web UI bundle at ${bundleDir} is incomplete`);
  }
  const { bundleId } = readUiBundleManifest(bundleDir);
  if (bundleId !== stamp.bundleId) {
    throw new Error(`Prebuilt web UI manifest bundleId (${bundleId}) does not match stamp (${stamp.bundleId})`);
  }
  return { built: false, bundleId, bundleDir, reason: 'prebuilt (OPENBITFUN_PREBUILT_UI=1)' };
}

// Resolve the runtime before starting costly Cargo builds. The returned
// packaging step can still run in parallel with the rest of the desktop build.
export async function prepareDesktopWebUi({
  rootDir = ROOT,
  outDir = DEFAULT_OUT_DIR,
  force = false,
  product = undefined,
  env = process.env,
  signal = undefined,
} = {}) {
  if (!force && env.OPENBITFUN_PREBUILT_UI === '1') {
    const verified = verifyPrebuiltWebBundle(outDir);
    console.log(`[desktop-web] Web UI bundle ${verified.reason} (bundleId ${verified.bundleId})`);
    return () => verified;
  }
  const { result, nshEnv, nsh, fingerprint } = prepareWebBuild({ rootDir, outDir, force, product, env });
  if (result) return () => result;
  try {
    const runtimeEnv = await webRuntimeEnvAsync(nshEnv, false, { signal });
    return () => packageDesktopWebUi({ rootDir, outDir, runtimeEnv, signal, fingerprint, nsh, product });
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(
      `Cannot prepare NSH ${NSH_VERSION} web runtime. ${error.message}\n` +
      'For native-only local builds, pass --no-web to desktop:dev or desktop:build. Browser access requires the web UI.',
      { cause: error },
    );
  }
}

export async function buildDesktopWebUiAsync(options) {
  const build = await prepareDesktopWebUi(options);
  return build();
}

async function packageDesktopWebUi({ rootDir, outDir, runtimeEnv, signal, fingerprint, nsh, product }) {
  signal?.throwIfAborted();
  const stagingDir = `${outDir}.staging-${process.pid}-${Date.now()}`;
  rmSync(stagingDir, { recursive: true, force: true });
  try {
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn('nsh', ['package', 'src/nsh-ui/WebApp.tsx', '--target', 'web', '-o', stagingDir], {
        cwd: rootDir,
        stdio: 'inherit',
        env: runtimeEnv,
        windowsHide: true,
        shell: process.platform === 'win32',
      });
      const onAbort = () => {
        if (!child.killed && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (error) => {
        signal?.removeEventListener('abort', onAbort);
        rejectPromise(error);
      });
      child.on('close', (code, exitSignal) => {
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) resolvePromise();
        else {
          rejectPromise(
            new Error(`nsh package src/nsh-ui/WebApp.tsx --target web failed (status ${code ?? exitSignal ?? 'unknown'})`),
          );
        }
      });
    });
    return finalizeStagedWebBundle({ rootDir, outDir, stagingDir, fingerprint, nsh, product });
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  let force = false;
  let outDir = DEFAULT_OUT_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') {
      force = true;
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = path.resolve(ROOT, argv[i + 1]);
      i += 1;
    }
  }
  return { force, outDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const { force, outDir } = parseCliArgs(process.argv.slice(2));
  buildDesktopWebUiAsync({ force, outDir, signal: controller.signal })
    .catch((error) => {
      if (controller.signal.aborted) {
        process.exitCode = 1;
        return;
      }
      console.error(`[desktop-web] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    })
    .finally(() => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    });
}

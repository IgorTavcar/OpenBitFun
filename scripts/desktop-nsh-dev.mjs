#!/usr/bin/env node
// Development loop of the native desktop app: builds the UI bundle, the backend
// library and the runner (`pnpm run desktop-nsh:build:dev`, the `desktop-dev` cargo
// profile: debug assertions and line tables, optimized dependencies), then runs
// `target/desktop-dev/openbitfun-nsh` connected to a local NSH dev server.
//
// Usage: node scripts/desktop-nsh-dev.mjs [--no-build] [--no-hmr] [--no-web | --wait-web] [--force] [--isolated-data | --shared-data]
//   --no-build       reuse the last build (`pnpm run desktop:preview:debug`)
//   --no-hmr         load the built UI bundle instead of starting a dev server
//   --no-web         skip building/refreshing the dev web UI bundle
//   --wait-web       wait for the dev web UI bundle before launching (default:
//                    refresh in the background when a web bundle already exists,
//                    since `UiBundleSource::current` reloads atomic swaps live)
//   --force          bypass native/web UI build fingerprint caches
//   --isolated-data  keep settings, workspaces and sessions in this checkout's
//                    `.openbitfun/desktop-dev/` instead of the installed app's data
//   --shared-data    the default: the installed app's data
// Explicit OPENBITFUN_USER_ROOT / OPENBITFUN_HOME values take precedence.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { ensureNsh, findMatchingNsh, NSH_VERSION, parseNshVersion, pruneStaleNshRustCaches } from './ci/install-nsh.mjs';
import { stampDevAppIdentity } from './desktop-nsh-package-common.mjs';

export { stampDevAppIdentity };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The NSH platform patches return this code for an application-requested restart.
const RESTART_EXIT_CODE = 75;

export function resolveDesktopDevDataMode(args = []) {
  if (args.includes('--shared-data') && args.includes('--isolated-data')) {
    throw new Error('Choose only one of --shared-data or --isolated-data');
  }
  return args.includes('--isolated-data') ? 'isolated' : 'shared';
}

export function resolveDesktopDevStorageEnvironment(env = process.env, rootDir = ROOT, dataMode = 'shared') {
  // Shared mode leaves path selection to the app, including caller overrides.
  if (dataMode === 'shared') return {};
  const storageDir = path.join(rootDir, '.openbitfun', 'desktop-dev');
  return {
    OPENBITFUN_USER_ROOT: env.OPENBITFUN_USER_ROOT || path.join(storageDir, 'user'),
    OPENBITFUN_HOME: env.OPENBITFUN_HOME || path.join(storageDir, 'home'),
  };
}

export function resolveDesktopDevWebMode(args = [], env = process.env, hasExistingWebBundle = false) {
  if (args.includes('--no-web') && args.includes('--wait-web')) {
    throw new Error('Choose only one of --no-web or --wait-web');
  }
  const flag = String(env.OPENBITFUN_DESKTOP_WEB_UI ?? '').trim().toLowerCase();
  if (args.includes('--no-web') || flag === 'off' || flag === '0' || flag === 'false') {
    return 'off';
  }
  if (args.includes('--wait-web')) return 'sync';
  return hasExistingWebBundle ? 'background' : 'sync';
}

export async function ensureDesktopDevNsh({ find = findMatchingNsh, ensure = ensureNsh } = {}) {
  const existing = find();
  if (existing) return existing;
  await ensure();
  const installed = find();
  if (!installed) {
    throw new Error(
      `NSH ${NSH_VERSION} is required for desktop hot reload. Run pnpm install (or pnpm run nsh:install).`,
    );
  }
  return installed;
}

export function desktopDevServerArgs(platform = process.platform) {
  const entry = platform === 'darwin' ? 'src/apps/desktop-nsh' : 'src/apps/desktop-nsh/BundledFontsApp.tsx';
  return ['dev', entry, '--server-only', '--host', '127.0.0.1', '--port', '0'];
}

function waitForDevServerUrl(server) {
  const output = [[server.stdout, process.stdout], [server.stderr, process.stderr]];
  return new Promise((resolve) => {
    const readers = output.map(([stream, destination]) => {
      stream.pipe(destination, { end: false });
      return createInterface({ input: stream });
    });
    for (const reader of readers) {
      reader.on('line', (line) => {
        const url = line.match(/dev server (ws:\/\/127\.0\.0\.1:\d+\/ws)\b/)?.[1];
        if (url) {
          for (const source of readers) source.close();
          for (const [stream] of output) stream.resume();
          resolve(url);
        }
      });
    }
  });
}

async function main(args) {
  const appDir = path.join(ROOT, 'target', 'desktop-nsh', 'nsh');
  const force = args.includes('--force');
  if (args.includes('--bundle-only')) {
    const { buildNativeUi } = await import('./desktop-nsh-package-common.mjs');
    buildNativeUi({ nshOut: appDir, force });
    stampDevAppIdentity(appDir, ROOT);
    return;
  }
  if (args.includes('--stamp-only')) {
    stampDevAppIdentity(appDir, ROOT);
    return;
  }
  const dataMode = resolveDesktopDevDataMode(args);
  const noBuild = args.includes('--no-build');
  const hmr = !noBuild && !args.includes('--no-hmr');
  const ensuredNsh = !noBuild ? await ensureDesktopDevNsh() : null;
  const nsh = hmr ? ensuredNsh : null;
  const webOutDir = path.join(ROOT, 'target', 'desktop-nsh', 'web');
  const hasExistingWebBundle = existsSync(path.join(webOutDir, 'OpenBitFun', 'index.html'));
  const webMode = resolveDesktopDevWebMode(args, process.env, hasExistingWebBundle);

  const children = new Set();
  const start = (command, args, options) => {
    const child = spawn(command, args, { cwd: ROOT, windowsHide: true, ...options });
    children.add(child);
    child.once('close', () => children.delete(child));
    return child;
  };
  const stopChildren = (signal) => {
    for (const child of children) {
      if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill(signal);
    }
  };
  let interrupted = false;
  const onSignal = (signal) => {
    interrupted = true;
    stopChildren(signal);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let runnerStarted = false;
  try {
    if (!noBuild) {
      const { runDesktopNshBuild } = await import('./desktop-nsh-build.mjs');
      // Refresh a stale web bundle without blocking native startup when the
      // backend already has a web bundle it can serve.
      if (webMode === 'background') {
        const {
          computeDesktopWebSourceFingerprint,
          planDesktopWebBuild,
          readNshVersion,
          resolveNshEnvironment,
        } = await import('./build-desktop-web-ui.mjs');
        const nshEnv = resolveNshEnvironment(process.env);
        const fingerprint = computeDesktopWebSourceFingerprint({ rootDir: ROOT, nshVersion: readNshVersion(nshEnv) });
        const webPlan = planDesktopWebBuild({ outDir: webOutDir, fingerprint, force, env: nshEnv });
        if (webPlan.shouldBuild && !interrupted) {
          console.log(`[desktop-dev] Refreshing web UI bundle in background (${webPlan.reason})...`);
          const web = start(
            process.execPath,
            [path.join(ROOT, 'scripts', 'build-desktop-web-ui.mjs'), ...(force ? ['--force'] : [])],
            { stdio: 'inherit', env: nshEnv },
          );
          web.once('error', (error) => console.error(`[desktop-dev] Web UI build failed: ${error.message}`));
        }
      }
      if (interrupted) return 1;
      await runDesktopNshBuild({
        profile: 'desktop-dev',
        skipWeb: webMode !== 'sync',
        devServer: hmr,
        force,
      });
    }
    if (interrupted) return 1;

    const runner = path.join(ROOT, 'target', 'desktop-dev', process.platform === 'win32' ? 'openbitfun-nsh.exe' : 'openbitfun-nsh');
    for (const [file, hint] of [[runner, 'pnpm run desktop-nsh:build:dev'], [appDir, 'pnpm run desktop-nsh:bundle']]) {
      if (!existsSync(file)) {
        throw new Error(`Missing ${path.relative(ROOT, file)}; run ${hint} first.`);
      }
    }
    stampDevAppIdentity(appDir, ROOT);

    let devUrl;
    let devExit;
    if (nsh) {
      pruneStaleNshRustCaches({
        repoRoot: ROOT,
        nshVersion: parseNshVersion(nsh.version) ?? NSH_VERSION,
        apps: ['src/apps/desktop-nsh'],
        env: process.env,
      });
      const server = start(nsh.binary, desktopDevServerArgs(), { stdio: ['ignore', 'pipe', 'pipe'] });
      devExit = once(server, 'exit').then(([code, signal]) => {
        throw new Error(`NSH development server stopped (${signal ?? code}).`);
      });
      devUrl = await Promise.race([waitForDevServerUrl(server), devExit]);
    }
    if (interrupted) return 1;

    const storage = resolveDesktopDevStorageEnvironment(process.env, ROOT, dataMode);
    console.log(`[desktop-dev] Data mode: ${dataMode}${storage.OPENBITFUN_USER_ROOT ? ` (${storage.OPENBITFUN_USER_ROOT})` : ''}`);
    const runnerOptions = {
      stdio: 'inherit',
      env: { ...process.env, ...storage, NSH_APP_DIR: appDir, OPENBITFUN_NSH_DEV_SERVER: devUrl },
    };
    let code;
    do {
      const child = start(runner, [], runnerOptions);
      runnerStarted = true;
      const runnerExit = once(child, 'exit').then(([status, signal]) => status ?? (signal ? 1 : 0));
      code = await (devExit ? Promise.race([runnerExit, devExit]) : runnerExit);
    } while (devUrl && code === RESTART_EXIT_CODE && !interrupted);
    return code;
  } catch (error) {
    if (interrupted) return 1;
    throw error;
  } finally {
    stopChildren('SIGTERM');
    if (runnerStarted && !noBuild) {
      try {
        const { runDesktopTargetGc } = await import('./desktop-nsh-package-common.mjs');
        runDesktopTargetGc({ profile: 'desktop-dev' });
      } catch {
        // Best-effort GC must never fail dev exit.
      }
    }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2).filter((arg) => arg !== '--'))
    .then((code) => { process.exitCode = code ?? 0; })
    .catch((error) => {
      console.error(`[desktop-dev] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}

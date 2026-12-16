#!/usr/bin/env node
// Builds the platform-independent UI and JS bundles once in CI so every OS/arch
// packaging runner reuses them instead of rebuilding the NSH browser bundle,
// `openbitfun-nsh-native` describe crate, DSH bridge, and plugin Host 5-7 times
// per release.
//
// Usage: node scripts/ci/build-shared-ui.mjs [--web-only] [--stage-dir <dir>]

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDesktopWebUiAsync } from '../build-desktop-web-ui.mjs';
import { buildNativeUiAsync, nativeUiStampPath, root, runAsync } from '../desktop-nsh-package-common.mjs';
import {
  prepareFigureMapAssets,
  prepareFigureRendererAsset,
  preparePdfRendererAsset,
  prepareWhiteboardRendererAsset,
  syncVendorAssets,
} from '../sync-nsh-vendor-assets.mjs';

function option(args, name) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

export async function buildSharedUi({
  webOnly = false,
  stageDir = path.join(root, 'target', 'shared-ui-bundle'),
  env = process.env,
} = {}) {
  const startedAt = performance.now();

  // Prepare vendored assets once before spawning parallel tasks so they never
  // race on `src/nsh-ui/assets/vendor/` or `src/apps/desktop-nsh/assets/vendor/`.
  prepareWhiteboardRendererAsset();
  preparePdfRendererAsset();
  prepareFigureRendererAsset();
  prepareFigureMapAssets();
  syncVendorAssets();

  const outDir = path.join(root, 'target', 'desktop-nsh');
  const webOut = path.join(outDir, 'web-release');
  const appleOut = path.join(outDir, 'nsh-release-apple');
  const nonAppleOut = path.join(outDir, 'nsh-release-bundled-fonts');

  const tasks = [
    buildDesktopWebUiAsync({ outDir: webOut, env }),
    runAsync(process.execPath, ['scripts/prepare-plugin-host.mjs'], { env }),
  ];

  if (!webOnly) {
    tasks.push(
      runAsync(process.execPath, ['scripts/prepare-dsh-profile.mjs'], { env }),
      (async () => {
        // Sequential between Apple and non-Apple so both `nsh build` calls do
        // not contend on `src/apps/desktop-nsh/.nsh/rust`. The second build
        // reuses the cached `description.json` in seconds.
        await buildNativeUiAsync({ nshOut: appleOut, target: 'aarch64-apple-darwin', release: true, env });
        await buildNativeUiAsync({ nshOut: nonAppleOut, target: 'x86_64-unknown-linux-gnu', release: true, env });
      })(),
    );
  }

  await Promise.all(tasks);

  rmSync(stageDir, { recursive: true, force: true });
  const commonDir = path.join(stageDir, 'common');
  mkdirSync(path.join(commonDir, 'target', 'desktop-nsh'), { recursive: true });
  cpSync(webOut, path.join(commonDir, 'target', 'desktop-nsh', 'web-release'), { recursive: true });

  const extHostDist = path.join(root, 'src', 'apps', 'extension-host', 'dist');
  mkdirSync(path.join(commonDir, 'src', 'apps', 'extension-host'), { recursive: true });
  cpSync(extHostDist, path.join(commonDir, 'src', 'apps', 'extension-host', 'dist'), { recursive: true });

  if (!webOnly) {
    const dshDist = path.join(root, 'packages', 'dsh-acp', 'dist-profile');
    if (!existsSync(dshDist)) {
      throw new Error(`Expected DSH profile output at ${dshDist}`);
    }
    mkdirSync(path.join(commonDir, 'packages', 'dsh-acp'), { recursive: true });
    cpSync(dshDist, path.join(commonDir, 'packages', 'dsh-acp', 'dist-profile'), { recursive: true });

    for (const [variant, srcOut] of [
      ['apple', appleOut],
      ['non-apple', nonAppleOut],
    ]) {
      const destBase = path.join(stageDir, variant, 'target', 'desktop-nsh');
      mkdirSync(destBase, { recursive: true });
      cpSync(srcOut, path.join(destBase, 'nsh-release'), { recursive: true });
      cpSync(nativeUiStampPath(srcOut), path.join(destBase, 'nsh-release.build-stamp.json'));
    }
  }

  console.log(`[shared-ui] Staged ${stageDir} in ${((performance.now() - startedAt) / 1000).toFixed(1)}s`);
  return { stageDir, webOut };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const stageDir = option(args, 'stage-dir');
  buildSharedUi({
    webOnly: args.includes('--web-only'),
    ...(stageDir ? { stageDir: path.resolve(stageDir) } : {}),
  }).catch((error) => {
    console.error(`[shared-ui] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

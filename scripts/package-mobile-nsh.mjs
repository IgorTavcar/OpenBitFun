#!/usr/bin/env node
// Builds the NSH phone app (`src/apps/mobile-nsh`): the shared UI with the
// `openbitfun/mobile` native module (Link controller, device key, OBP client).
//
// Usage: node scripts/package-mobile-nsh.mjs <ios-simulator|ios|android|harmonyos> [--run] [nsh package flags...]
//   ios-simulator  an ad hoc signed `.app` for the simulator (`--run` installs and launches it)
//   ios            a signed `.ipa` (`--sign "Apple Distribution: ..." --profile x.mobileprovision`),
//                  or an unsigned `.app` without `--sign`
//   android        an `.apk` (`--keystore`, `--key-alias` for release; the debug key otherwise);
//                  needs the Android SDK (platform 35), the NDK (ANDROID_NDK_HOME), a JDK and
//                  the Rust targets of its ABIs (default arm64-v8a and armeabi-v7a; `--abi`)
//   harmonyos      a signed `.hap`; needs the OpenHarmony NDK, DevEco Studio's hvigorw/ohpm/hdc,
//                  a JDK and the aarch64-unknown-linux-ohos Rust target
// Output: target/mobile-nsh/<target>/, or `-o <dir>`. NSH needs Rust 1.97 or newer.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isManagedBuildDirCargo } from './cargo-build-inventory.mjs';
import { NSH_VERSION, pruneStaleNshRustCaches } from './ci/install-nsh.mjs';
import { runtimeEnv } from './nsh-motion-runtime.mjs';
import { syncVendorAssets } from './sync-nsh-vendor-assets.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'src', 'apps', 'mobile-nsh');
export const MOBILE_TARGETS = ['ios-simulator', 'ios', 'android', 'harmonyos'];

// Give just this package process a private build-tools directory. Keep the
// SDK, its NDK, and signing tools intact. NSH's dev host already permits only
// 127.0.0.1, but its packaged AppActivity lacks the corresponding manifest flag.
export function withAndroidManifest(env, build) {
  const sdk = path.resolve(env.ANDROID_HOME || env.ANDROID_SDK_ROOT ||
    (process.platform === 'win32' ? path.join(env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Android', 'Sdk')
      : path.join(homedir(), process.platform === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk')));
  const exe = process.platform === 'win32' ? 'aapt2.exe' : 'aapt2';
  const root = path.join(sdk, 'build-tools');
  const version = readdirSync(root).filter(name => existsSync(path.join(root, name, exe)))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
  if (!version) throw new Error(`Missing Android SDK build-tools in ${root}`);
  const tools = path.join(root, version);
  const stage = mkdtempSync(path.join(tmpdir(), 'openbitfun-android-'));
  try {
    for (const name of ['platforms', 'platform-tools', 'ndk']) {
      const src = path.join(sdk, name);
      if (existsSync(src)) symlinkSync(src, path.join(stage, name), 'junction');
    }
    const dest = path.join(stage, 'build-tools', version);
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(tools, { withFileTypes: true })) {
      const from = path.join(tools, entry.name);
      const to = path.join(dest, entry.name);
      if (entry.isDirectory()) symlinkSync(from, to, 'junction');
      else if (entry.name !== exe) {
        if (process.platform === 'win32') copyFileSync(from, to);
        else symlinkSync(from, to);
      }
    }
    const source = path.join(ROOT, 'patches', `nsh-${NSH_VERSION.slice(1)}`, 'android-manifest.rs');
    execFileSync('rustc', ['--edition=2021', source, '-o', path.join(dest, exe)], {
      env, windowsHide: true, stdio: 'inherit',
    });
    return build({ ...env, ANDROID_HOME: stage, ANDROID_SDK_ROOT: stage,
      OPENBITFUN_ANDROID_AAPT2: path.join(tools, exe) });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function mobilePackageCommand(args, env = process.env, managedBuildDir) {
  const [target, ...rest] = args;
  if (!MOBILE_TARGETS.includes(target)) {
    throw new Error(`Choose a target: ${MOBILE_TARGETS.join(', ')}`);
  }
  // `-o <dir>` / `--out <dir>` replaces the default output directory.
  const outIndex = rest.findIndex((arg) => arg === '-o' || arg === '--out');
  const out =
    outIndex >= 0 && rest[outIndex + 1]
      ? path.resolve(rest[outIndex + 1])
      : path.join(ROOT, 'target', 'mobile-nsh', target);
  const flags =
    outIndex >= 0
      ? rest.filter((_, index) => index !== outIndex && index !== outIndex + 1)
      : rest;
  // Managed Cargo writes into .nsh/rust-describe/target regardless of this
  // override. NSH probes the override first and can package an old Android
  // runner even after Cargo has just rebuilt the current native module.
  if (target === 'android' && env.CARGO_TARGET_DIR && (managedBuildDir ?? isManagedBuildDirCargo())) {
    env = { ...env };
    delete env.CARGO_TARGET_DIR;
  }
  return {
    command: 'nsh',
    args: ['package', APP_DIR, '--target', target, '-o', out, ...flags],
    env,
    out,
  };
}

function main(args) {
  const { command, args: nshArgs, env, out } = mobilePackageCommand(args);
  pruneStaleNshRustCaches({ repoRoot: ROOT, apps: ['src/apps/mobile-nsh'], env });
  // The app ships its own copy of the shared UI's document renderers.
  syncVendorAssets();
  console.log(`[mobile-nsh] nsh ${nshArgs.join(' ')}`);
  const build = buildEnv => spawnSync(command, nshArgs, {
    cwd: ROOT,
    env: buildEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  const runtime = runtimeEnv(args[0], env);
  const result = args[0] === 'android' ? withAndroidManifest(runtime, build) : build(runtime);
  if (result.error) {
    console.error(`[mobile-nsh] could not run nsh: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status === 0) console.log(`[mobile-nsh] output: ${path.relative(ROOT, out)}`);
  process.exit(result.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2).filter((arg) => arg !== '--'));
  } catch (error) {
    console.error(`[mobile-nsh] ${error.message}`);
    process.exit(1);
  }
}

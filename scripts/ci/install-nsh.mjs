#!/usr/bin/env node
// Installs a pinned commit of the NSH CLI (`nsh`) from `longbridge/nsh` `main`,
// which builds the native desktop app's UI bundle (`nsh build src/apps/desktop-nsh`),
// its web bundle, and runs the headless UI suite (`cd src/nsh-ui && nsh test .`).
//
// The NSH crates of the desktop runner (`src/apps/desktop-nsh/native/Cargo.toml`)
// and mobile native module (`src/apps/mobile-nsh/native/Cargo.toml`) are pinned
// to the same Git revision (`NSH_GIT_REV`): bump them together and follow
// `docs/architecture/nsh-frontend.md#upgrading-nsh`. `pnpm-workspace.yaml` sets
// `optimisticRepeatInstall: false` so `pnpm install` re-runs `postinstall` on
// existing checkouts after a bump even when `pnpm-lock.yaml` is unchanged.
//
// Usage:
//   node scripts/ci/install-nsh.mjs [--dir <install dir>] [--with-web] [--force]
//   node scripts/ci/install-nsh.mjs --ensure [--dir <install dir>] [--with-web]
//   node scripts/ci/install-nsh.mjs --postinstall [--dir <install dir>]
//
// `--ensure` skips building when the pinned commit is already present and
// links/shims it into `<repo>/node_modules/.bin/nsh` so `pnpm run ...` works
// without shell PATH changes. `--postinstall` adds CI and opt-out guards
// (`OPENBITFUN_SKIP_NSH_INSTALL=1`) for `pnpm install`.
// Appends `<dir>/bin` to GITHUB_PATH when set; prints the installed version.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const NSH_GIT_REPO = 'https://github.com/longbridge/nsh.git';
export const NSH_GIT_REV = '9c98022c1391c437dfb93e98dde60f133359015e';
export const NSH_SHORT_REV = NSH_GIT_REV.slice(0, 7);
export const NSH_CRATE_VERSION = '0.9.0';
export const NSH_VERSION = `v${NSH_CRATE_VERSION}-main.${NSH_SHORT_REV}`;

export const NSH_PLATFORMS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
  'win32-x64',
];

export function isSupportedNshPlatform(platform = process.platform, arch = process.arch) {
  return NSH_PLATFORMS.includes(`${platform}-${arch}`);
}

export function nshBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'nsh.exe' : 'nsh';
}

export function parseNshVersion(output) {
  const match = String(output ?? '').match(
    /\bnsh\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s*\(([^)]+)\))?/i,
  );
  if (!match) return null;
  const [, rawVersion, detail = ''] = match;
  if (rawVersion.includes('-')) return `v${rawVersion}`;
  if (rawVersion === NSH_CRATE_VERSION && new RegExp(`^${NSH_SHORT_REV}\\b`, 'i').test(detail.trim())) {
    return NSH_VERSION;
  }
  return `v${rawVersion}`;
}

export function readNshVersion(binary) {
  if (!binary || !existsSync(binary)) return null;
  try {
    const raw = execFileSync(binary, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    const version = parseNshVersion(raw);
    return version ? { raw, version } : null;
  } catch {
    return null;
  }
}

export function isDirOnPath(dir, env = process.env, platform = process.platform) {
  const sep = platform === 'win32' ? ';' : ':';
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = normalize(dir);
  return String(env.PATH ?? '')
    .split(sep)
    .filter(Boolean)
    .some((entry) => {
      try {
        return normalize(entry) === target;
      } catch {
        return false;
      }
    });
}

export function findMatchingNsh({
  dir,
  env = process.env,
  platform = process.platform,
  repoRoot = REPO_ROOT,
  readVersion = readNshVersion,
} = {}) {
  const installDir = dir ?? env.OPENBITFUN_NSH_DIR ?? path.join(homedir(), '.nsh');
  const binName = nshBinaryName(platform);
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const skipDirs = new Set([normalize(path.join(repoRoot, 'node_modules', '.bin'))]);
  const candidates = [path.join(installDir, 'bin', binName)];
  const sep = platform === 'win32' ? ';' : ':';
  for (const entry of String(env.PATH ?? '').split(sep).filter(Boolean)) {
    let normalized;
    try {
      normalized = normalize(entry);
    } catch {
      continue;
    }
    if (skipDirs.has(normalized)) continue;
    skipDirs.add(normalized);
    candidates.push(path.join(entry, binName));
  }
  const seen = new Set();
  for (const candidate of candidates) {
    const key = normalize(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    const info = readVersion(candidate);
    if (info?.version === NSH_VERSION) {
      return {
        binary: candidate,
        bin: path.dirname(candidate),
        version: info.raw,
        source: key === normalize(path.join(installDir, 'bin', binName)) ? 'dir' : 'path',
      };
    }
  }
  return null;
}

export function linkNshIntoNodeModulesBin(
  binary,
  { repoRoot = REPO_ROOT, platform = process.platform } = {},
) {
  const nodeModules = path.join(repoRoot, 'node_modules');
  if (!existsSync(nodeModules)) return null;
  const binDir = path.join(nodeModules, '.bin');
  mkdirSync(binDir, { recursive: true });
  if (platform === 'win32') {
    const cmdPath = path.join(binDir, 'nsh.cmd');
    const ps1Path = path.join(binDir, 'nsh.ps1');
    const shPath = path.join(binDir, 'nsh');
    const escapedPs1 = binary.replace(/"/g, '`"');
    const posixBinary = binary.replace(/\\/g, '/').replace(/'/g, `'\\''`);
    writeFileSync(cmdPath, `@ECHO off\r\n"${binary}" %*\r\n`);
    writeFileSync(ps1Path, `& "${escapedPs1}" @args\r\nexit $LASTEXITCODE\r\n`);
    writeFileSync(shPath, `#!/bin/sh\nexec '${posixBinary}' "$@"\n`);
    return cmdPath;
  }
  const linkPath = path.join(binDir, 'nsh');
  try {
    if (lstatSync(linkPath).isSymbolicLink() && readlinkSync(linkPath) === binary) {
      return linkPath;
    }
  } catch {
    // Link does not exist yet or is not a symlink; replace it below.
  }
  rmSync(linkPath, { force: true });
  symlinkSync(binary, linkPath);
  try {
    chmodSync(binary, 0o755);
  } catch {
    // Ignore when the target binary is owned by another user / read-only store.
  }
  return linkPath;
}

function moveDirectory(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
    cpSync(from, to, { recursive: true });
  }
}

function gitHead(dir) {
  if (!existsSync(path.join(dir, '.git'))) return null;
  const result = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Ensures a clean Git checkout of `longbridge/nsh` at `NSH_GIT_REV` with `.git`
 * intact so `nsh-cli/build.rs` embeds `NSH_GIT_SHA` and `NSH_GIT_SHA_FULL`.
 */
export function ensureNshCheckout({
  checkoutDir,
  env = process.env,
} = {}) {
  const explicit = env.OPENBITFUN_NSH_SOURCE_DIR;
  if (explicit && gitHead(explicit) === NSH_GIT_REV) {
    return explicit;
  }
  const dest = checkoutDir ?? path.join(homedir(), '.nsh-src', NSH_SHORT_REV);
  if (gitHead(dest) === NSH_GIT_REV) {
    return dest;
  }
  mkdirSync(path.dirname(dest), { recursive: true });
  const stage = mkdtempSync(path.join(path.dirname(dest), `.nsh-src-${NSH_SHORT_REV}-`));
  try {
    console.log(`[install-nsh] Fetching ${NSH_GIT_REPO} @ ${NSH_SHORT_REV}`);
    execFileSync('git', ['init', '-q'], { cwd: stage, env, windowsHide: true, stdio: 'inherit' });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: stage, env, windowsHide: true, stdio: 'inherit' });
    execFileSync('git', ['config', 'core.eol', 'lf'], { cwd: stage, env, windowsHide: true, stdio: 'inherit' });
    let fetched = false;
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        execFileSync('git', ['fetch', '--depth', '1', NSH_GIT_REPO, NSH_GIT_REV], {
          cwd: stage,
          env,
          windowsHide: true,
          stdio: 'inherit',
        });
        fetched = true;
        break;
      } catch (error) {
        lastError = error;
        console.warn(`[install-nsh] git fetch attempt ${attempt}/3 failed`);
      }
    }
    if (!fetched) {
      throw new Error(`Could not fetch ${NSH_GIT_REPO} @ ${NSH_GIT_REV}: ${lastError?.message ?? 'unknown error'}`);
    }
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'checkout', '-q', '--force', '--detach', 'FETCH_HEAD'], {
      cwd: stage,
      env,
      windowsHide: true,
      stdio: 'inherit',
    });
    if (gitHead(stage) !== NSH_GIT_REV) {
      throw new Error(`Checked out unexpected revision at ${stage}`);
    }
    rmSync(dest, { recursive: true, force: true });
    try {
      moveDirectory(stage, dest);
    } catch (error) {
      if (gitHead(dest) !== NSH_GIT_REV) throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return dest;
}

export function resolveCargoTargetDir(workspaceDir, env = process.env) {
  const cargo = env.CARGO || 'cargo';
  const raw = execFileSync(cargo, ['metadata', '--no-deps', '--format-version', '1'], {
    cwd: workspaceDir,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  const metadata = JSON.parse(raw);
  if (!metadata.target_directory) {
    throw new Error(`cargo metadata in ${workspaceDir} did not report target_directory`);
  }
  return metadata.target_directory;
}

function findPackageDir(workspaceDir, packageName, env = process.env) {
  const cargo = env.CARGO || 'cargo';
  const raw = execFileSync(cargo, ['metadata', '--format-version', '1'], {
    cwd: workspaceDir,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  const metadata = JSON.parse(raw);
  const pkg = metadata.packages?.find((entry) => entry.name === packageName);
  if (!pkg?.manifest_path) {
    throw new Error(`Could not locate crate ${packageName} in ${workspaceDir} cargo metadata`);
  }
  return path.dirname(pkg.manifest_path);
}

function compilerTargetsWasm32(compiler, env = process.env) {
  const work = mkdtempSync(path.join(tmpdir(), 'openbitfun-wasm-probe-'));
  try {
    const src = path.join(work, 'probe.c');
    const obj = path.join(work, 'probe.o');
    writeFileSync(src, 'int openbitfun_wasm_probe(void) { return 0; }\n');
    const res = spawnSync(compiler, ['--target=wasm32-unknown-unknown', '-c', src, '-o', obj], {
      env,
      windowsHide: true,
      stdio: 'ignore',
    });
    return res.status === 0 && existsSync(obj);
  } catch {
    return false;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function candidateAndroidNdkClangs(env = process.env, platform = process.platform) {
  const exe = platform === 'win32' ? 'clang.exe' : 'clang';
  const ndkRoots = [];
  for (const key of ['ANDROID_NDK_HOME', 'ANDROID_NDK_ROOT', 'NDK_HOME']) {
    if (env[key]) ndkRoots.push(env[key]);
  }
  const sdkRoots = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    platform === 'darwin' ? path.join(homedir(), 'Library', 'Android', 'sdk') : null,
    platform === 'linux' ? path.join(homedir(), 'Android', 'Sdk') : null,
    platform === 'win32' && env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Android', 'Sdk') : null,
  ].filter(Boolean);
  for (const sdk of sdkRoots) {
    const ndkDir = path.join(sdk, 'ndk');
    if (!existsSync(ndkDir)) continue;
    try {
      const versions = readdirSync(ndkDir).sort().reverse();
      for (const ver of versions) ndkRoots.push(path.join(ndkDir, ver));
    } catch {
      // Ignore unreadable SDK directories.
    }
  }
  const clangs = [];
  for (const root of ndkRoots) {
    const prebuilt = path.join(root, 'toolchains', 'llvm', 'prebuilt');
    if (!existsSync(prebuilt)) continue;
    try {
      for (const host of readdirSync(prebuilt)) {
        const candidate = path.join(prebuilt, host, 'bin', exe);
        if (existsSync(candidate)) clangs.push(candidate);
      }
    } catch {
      // Ignore unreadable NDK prebuilt directories.
    }
  }
  return clangs;
}

function findRustupLlvmAr(env = process.env, platform = process.platform) {
  const arName = platform === 'win32' ? 'llvm-ar.exe' : 'llvm-ar';
  try {
    const sysroot = execFileSync('rustc', ['--print', 'sysroot'], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const vv = execFileSync('rustc', ['-vV'], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const host = vv.match(/^host:\s*(\S+)$/m)?.[1];
    if (!host) return null;
    const candidate = path.join(sysroot, 'lib', 'rustlib', host, 'bin', arName);
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function executableWorks(tool, args = ['--version'], env = process.env) {
  const res = spawnSync(tool, args, { env, windowsHide: true, stdio: 'ignore' });
  return res.status === 0;
}

function ensureRustupLlvmTools(env = process.env) {
  const probe = spawnSync('rustup', ['--version'], {
    env,
    windowsHide: true,
    stdio: 'ignore',
  });
  if (probe.status !== 0) return false;
  console.log('[install-nsh] Adding rustup component llvm-tools');
  const added = spawnSync('rustup', ['component', 'add', 'llvm-tools'], {
    env,
    windowsHide: true,
    stdio: 'inherit',
  });
  return added.status === 0;
}

/**
 * Resolves a C compiler capable of targeting `wasm32-unknown-unknown` and a
 * matching `llvm-ar` archiver for building `nsh-platform-web` (`zstd-sys`).
 */
export function findWasm32Toolchain(env = process.env, platform = process.platform) {
  const candidates = [];
  if (env.CC_wasm32_unknown_unknown) candidates.push(env.CC_wasm32_unknown_unknown);
  if (env.CC) candidates.push(env.CC);
  candidates.push(platform === 'win32' ? 'clang.exe' : 'clang');
  if (platform === 'darwin') {
    candidates.push('/opt/homebrew/opt/llvm/bin/clang', '/usr/local/opt/llvm/bin/clang');
  } else if (platform === 'win32') {
    candidates.push('C:\\Program Files\\LLVM\\bin\\clang.exe');
  }
  candidates.push(...candidateAndroidNdkClangs(env, platform));

  const seen = new Set();
  let cc = null;
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (compilerTargetsWasm32(candidate, env)) {
      cc = candidate;
      break;
    }
  }
  if (!cc) {
    const hint = platform === 'darwin'
      ? 'Apple clang lacks the wasm32 target. Install Homebrew LLVM (`brew install llvm`) or Android NDK, or set CC_wasm32_unknown_unknown and AR_wasm32_unknown_unknown.'
      : 'Install clang + llvm (with wasm32 target support) or set CC_wasm32_unknown_unknown and AR_wasm32_unknown_unknown.';
    throw new Error(`No C compiler capable of compiling for wasm32-unknown-unknown was found. ${hint}`);
  }

  const arName = platform === 'win32' ? 'llvm-ar.exe' : 'llvm-ar';
  const arCandidates = [];
  if (env.AR_wasm32_unknown_unknown) arCandidates.push(env.AR_wasm32_unknown_unknown);
  if (env.AR) arCandidates.push(env.AR);
  if (path.isAbsolute(cc)) {
    const sibling = path.join(path.dirname(cc), arName);
    if (existsSync(sibling)) arCandidates.push(sibling);
  }
  arCandidates.push(arName);
  if (platform === 'darwin') {
    arCandidates.push('/opt/homebrew/opt/llvm/bin/llvm-ar', '/usr/local/opt/llvm/bin/llvm-ar');
  } else if (platform === 'win32') {
    arCandidates.push('C:\\Program Files\\LLVM\\bin\\llvm-ar.exe');
  } else {
    arCandidates.push('llvm-ar-20', 'llvm-ar-19', 'llvm-ar-18', 'llvm-ar-17', 'llvm-ar-16');
  }
  const rustupAr = findRustupLlvmAr(env, platform);
  if (rustupAr) arCandidates.push(rustupAr);

  let ar = null;
  for (const candidate of arCandidates) {
    if (candidate && executableWorks(candidate, ['--version'], env)) {
      ar = candidate;
      break;
    }
  }
  if (!ar && ensureRustupLlvmTools(env)) {
    const installedAr = findRustupLlvmAr(env, platform);
    if (installedAr && executableWorks(installedAr, ['--version'], env)) {
      ar = installedAr;
    }
  }
  if (!ar) {
    throw new Error(
      'No llvm-ar was found for wasm32-unknown-unknown. Install llvm or run `rustup component add llvm-tools`, or set AR_wasm32_unknown_unknown.',
    );
  }
  return { cc, ar };
}

function ensureWasm32RustTarget(env = process.env) {
  const installed = spawnSync('rustup', ['target', 'list', '--installed'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (installed.status === 0 && installed.stdout.split(/\r?\n/).includes('wasm32-unknown-unknown')) {
    return;
  }
  if (installed.status === 0) {
    console.log('[install-nsh] Adding rustup target wasm32-unknown-unknown');
    execFileSync('rustup', ['target', 'add', 'wasm32-unknown-unknown'], {
      env,
      windowsHide: true,
      stdio: 'inherit',
    });
  }
}

/**
 * Builds the requested `runtime/web` artifacts (`nsh-browser.wasm` and/or
 * `nsh-dev.wasm`, plus `nsh.js`, `browser/*`, and `nsh-syntaxes.bin`) from the
 * pinned `longbridge/nsh` checkout.
 */
export function buildWebRuntime({
  checkoutDir,
  destDir,
  development = false,
  both = false,
  env = process.env,
} = {}) {
  const source = checkoutDir ?? ensureNshCheckout({ env });
  mkdirSync(path.join(destDir, 'browser'), { recursive: true });
  const webSrc = path.join(source, 'crates', 'nsh-platform-web', 'web');
  copyFileSync(path.join(webSrc, 'nsh.js'), path.join(destDir, 'nsh.js'));
  for (const entry of readdirSync(path.join(webSrc, 'browser'), { withFileTypes: true })) {
    if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.txt'))) {
      copyFileSync(path.join(webSrc, 'browser', entry.name), path.join(destDir, 'browser', entry.name));
    }
  }

  const syntaxesDest = path.join(destDir, 'nsh-syntaxes.bin');
  if (!existsSync(syntaxesDest)) {
    const twoFaceDir = findPackageDir(source, 'two-face', env);
    copyFileSync(path.join(twoFaceDir, 'generated', 'syntaxes-fancy-newlines.bin'), syntaxesDest);
  }

  const artifacts = both
    ? [
        { features: 'published-page', file: 'nsh-browser.wasm' },
        { features: 'dev', file: 'nsh-dev.wasm' },
      ]
    : [development ? { features: 'dev', file: 'nsh-dev.wasm' } : { features: 'published-page', file: 'nsh-browser.wasm' }];

  const missing = artifacts.filter(({ file }) => !existsSync(path.join(destDir, file)));
  if (missing.length === 0) return destDir;

  ensureWasm32RustTarget(env);
  const { cc, ar } = findWasm32Toolchain(env);
  const cargo = env.CARGO || 'cargo';
  const targetDir = resolveCargoTargetDir(source, env);
  const buildEnv = {
    ...env,
    CC_wasm32_unknown_unknown: cc,
    AR_wasm32_unknown_unknown: ar,
  };

  for (const { features, file } of missing) {
    console.log(`[install-nsh] Building web runtime ${file} (${features}) from ${NSH_SHORT_REV}`);
    execFileSync(
      cargo,
      [
        'build',
        '--locked',
        '--profile',
        'web',
        '-p',
        'nsh-platform-web',
        '--no-default-features',
        '--features',
        features,
        '--target',
        'wasm32-unknown-unknown',
      ],
      { cwd: source, env: buildEnv, windowsHide: true, stdio: 'inherit' },
    );
    const builtWasm = path.join(targetDir, 'wasm32-unknown-unknown', 'web', 'nsh_platform_web.wasm');
    if (!existsSync(builtWasm)) {
      throw new Error(`Expected wasm output at ${builtWasm}`);
    }
    copyFileSync(builtWasm, path.join(destDir, file));
  }
  return destDir;
}

function readWebComponentRecord(dir) {
  const recordPath = path.join(dir, 'components', 'web.json');
  if (!existsSync(recordPath)) return null;
  try {
    return JSON.parse(readFileSync(recordPath, 'utf8'));
  } catch {
    return null;
  }
}

export async function installNsh({
  dir = process.env.OPENBITFUN_NSH_DIR || path.join(homedir(), '.nsh'),
  withWeb = false,
  force = false,
  env = process.env,
} = {}) {
  const binName = nshBinaryName();
  const existingBin = path.join(dir, 'bin', binName);
  const existingInfo = !force ? readNshVersion(existingBin) : null;
  if (existingInfo?.version === NSH_VERSION) {
    if (withWeb) {
      const record = readWebComponentRecord(dir);
      const needsWeb =
        record?.commit !== NSH_SHORT_REV ||
        !existsSync(path.join(dir, 'runtime', 'web', 'nsh-browser.wasm')) ||
        !existsSync(path.join(dir, 'runtime', 'web', 'nsh-dev.wasm'));
      if (needsWeb) {
        const checkoutDir = ensureNshCheckout({ env });
        buildWebRuntime({ checkoutDir, destDir: path.join(dir, 'runtime', 'web'), both: true, env });
        mkdirSync(path.join(dir, 'components'), { recursive: true });
        writeFileSync(
          path.join(dir, 'components', 'web.json'),
          `${JSON.stringify({ version: NSH_CRATE_VERSION, commit: NSH_SHORT_REV })}\n`,
        );
      }
    }
    const bin = path.join(dir, 'bin');
    console.log(`[install-nsh] Using existing ${existingInfo.raw} (${existingBin})`);
    if (process.env.GITHUB_PATH) appendFileSync(process.env.GITHUB_PATH, `${bin}\n`);
    return { bin, version: existingInfo.raw };
  }

  console.log(`[install-nsh] Building NSH ${NSH_VERSION} from ${NSH_GIT_REPO} into ${dir}`);
  const checkoutDir = ensureNshCheckout({ env });
  const cliPatch = path.join(REPO_ROOT, 'patches', `nsh-${NSH_VERSION.slice(1)}`, 'cli.patch');
  if (existsSync(cliPatch)) {
    const cliDir = path.join(checkoutDir, 'crates', 'nsh-cli');
    const patchContent = readFileSync(cliPatch, 'utf8').replace(/\r\n/g, '\n');
    const alreadyApplied = spawnSync('git', ['apply', '--no-index', '--check', '--reverse', '-'], {
      cwd: cliDir,
      env: { ...env, GIT_CEILING_DIRECTORIES: checkoutDir },
      input: patchContent,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    }).status === 0;
    if (!alreadyApplied) {
      execFileSync('git', ['apply', '--no-index', '--whitespace=nowarn', '-'], {
        cwd: cliDir,
        env: { ...env, GIT_CEILING_DIRECTORIES: checkoutDir },
        input: patchContent,
        windowsHide: true,
        stdio: ['pipe', 'inherit', 'inherit'],
      });
    }
  }
  const cargo = env.CARGO || 'cargo';
  // Override upstream's fat-LTO / single-CGU release profile for the host CLI
  // so local installs and 7 GiB CI runners build nsh-cli quickly without OOM;
  // `nsh-platform-web` keeps upstream's `web` profile for minimal Wasm size.
  execFileSync(
    cargo,
    [
      'build',
      '--locked',
      '--release',
      '-p',
      'nsh-cli',
      '--config',
      'profile.release.lto=false',
      '--config',
      'profile.release.codegen-units=16',
    ],
    {
      cwd: checkoutDir,
      env,
      windowsHide: true,
      stdio: 'inherit',
    },
  );
  const targetDir = resolveCargoTargetDir(checkoutDir, env);
  const builtBinary = path.join(targetDir, 'release', binName);
  if (!existsSync(builtBinary)) {
    throw new Error(`Expected built NSH CLI binary at ${builtBinary}`);
  }

  const work = mkdtempSync(path.join(tmpdir(), 'openbitfun-nsh-'));
  try {
    const staged = path.join(work, 'nsh');
    mkdirSync(path.join(staged, 'bin'), { recursive: true });
    copyFileSync(builtBinary, path.join(staged, 'bin', binName));
    if (process.platform !== 'win32') {
      chmodSync(path.join(staged, 'bin', binName), 0o755);
    }

    // Preserve a matching web runtime component if already present in `dir`.
    const prevRecord = readWebComponentRecord(dir);
    if (prevRecord?.commit === NSH_SHORT_REV && existsSync(path.join(dir, 'runtime', 'web'))) {
      cpSync(path.join(dir, 'runtime', 'web'), path.join(staged, 'runtime', 'web'), { recursive: true });
      mkdirSync(path.join(staged, 'components'), { recursive: true });
      writeFileSync(
        path.join(staged, 'components', 'web.json'),
        `${JSON.stringify({ version: NSH_CRATE_VERSION, commit: NSH_SHORT_REV })}\n`,
      );
    }
    if (withWeb) {
      buildWebRuntime({ checkoutDir, destDir: path.join(staged, 'runtime', 'web'), both: true, env });
      mkdirSync(path.join(staged, 'components'), { recursive: true });
      writeFileSync(
        path.join(staged, 'components', 'web.json'),
        `${JSON.stringify({ version: NSH_CRATE_VERSION, commit: NSH_SHORT_REV })}\n`,
      );
    }

    // Replace the whole directory so runtimes of another revision do not stay.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(path.dirname(dir), { recursive: true });
    moveDirectory(staged, dir);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const bin = path.join(dir, 'bin');
  const installedBinary = path.join(bin, binName);
  const version = execFileSync(installedBinary, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  if (parseNshVersion(version) !== NSH_VERSION) {
    throw new Error(`Installed NSH binary reported "${version}", expected ${NSH_VERSION}`);
  }
  console.log(`[install-nsh] Installed ${version}`);
  if (process.env.GITHUB_PATH) appendFileSync(process.env.GITHUB_PATH, `${bin}\n`);
  return { bin, version };
}

export async function ensureNsh({
  dir,
  repoRoot = REPO_ROOT,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  postinstall = false,
  withWeb = false,
  install = installNsh,
  find = findMatchingNsh,
  link = linkNshIntoNodeModulesBin,
} = {}) {
  const installDir = dir ?? env.OPENBITFUN_NSH_DIR ?? path.join(homedir(), '.nsh');
  if (env.OPENBITFUN_SKIP_NSH_INSTALL === '1') {
    console.log('[install-nsh] Skipping NSH CLI installation (OPENBITFUN_SKIP_NSH_INSTALL=1).');
    return { skipped: true, reason: 'env' };
  }
  const existing = find({ dir: installDir, env, platform, repoRoot });
  if (existing && !withWeb) {
    const linked = link(existing.binary, { repoRoot, platform });
    console.log(`[install-nsh] Using existing ${existing.version} (${existing.binary})`);
    return { ...existing, linked, installed: false };
  }
  if (postinstall && env.CI) {
    console.log('[install-nsh] Skipping NSH CLI build in CI postinstall (run "node scripts/ci/install-nsh.mjs" when NSH is needed).');
    return { skipped: true, reason: 'ci' };
  }
  if (postinstall && !isSupportedNshPlatform(platform, arch)) {
    console.warn(`[install-nsh] No pinned NSH ${NSH_VERSION} configuration for ${platform}-${arch}; skipping.`);
    return { skipped: true, reason: 'unsupported-platform' };
  }
  let installed;
  try {
    installed = await install({ dir: installDir, withWeb });
  } catch (error) {
    if (postinstall) {
      throw new Error(
        `${error.message}\nSet OPENBITFUN_SKIP_NSH_INSTALL=1 to skip NSH CLI installation during pnpm install.`,
      );
    }
    throw error;
  }
  const binary = path.join(installed.bin, nshBinaryName(platform));
  const linked = link(binary, { repoRoot, platform });
  if (!env.GITHUB_PATH && !isDirOnPath(installed.bin, env, platform)) {
    console.log(
      `[install-nsh] Linked into node_modules/.bin/nsh for pnpm scripts. To run "nsh" directly in your shell, add ${installed.bin} to PATH.`,
    );
  }
  return { ...installed, binary, linked, installed: true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dirIndex = args.indexOf('--dir');
  const dir = dirIndex >= 0 ? path.resolve(args[dirIndex + 1]) : undefined;
  const postinstall = args.includes('--postinstall');
  const ensure = postinstall || args.includes('--ensure');
  const withWeb = args.includes('--with-web');
  const force = args.includes('--force');
  const run = ensure
    ? () => ensureNsh({ ...(dir ? { dir } : {}), postinstall, withWeb })
    : async () => {
        const result = await installNsh({ ...(dir ? { dir } : {}), withWeb, force });
        const binary = path.join(result.bin, nshBinaryName());
        linkNshIntoNodeModulesBin(binary);
        if (!process.env.GITHUB_PATH && !isDirOnPath(result.bin)) {
          console.log(
            `[install-nsh] To run "nsh" directly in your shell, add ${result.bin} to PATH (or use "pnpm exec nsh").`,
          );
        }
        return result;
      };
  run().catch((error) => {
    console.error(`[install-nsh] ${error.message}`);
    process.exitCode = 1;
  });
}

// Stage immutable copies per patch digest so Cargo, other apps and concurrent
// builds stay isolated. Rendering and accessibility follow each native host.
// When upgrading NSH, update `patches/nsh-<version>/` and the crate
// `checksum` table below per `docs/architecture/nsh-frontend.md#upgrading-nsh`.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findMatchingNsh, NSH_VERSION } from './ci/install-nsh.mjs';

const root = path.resolve(import.meta.dirname, '..');
const version = NSH_VERSION.slice(1);
const patches = path.join(root, 'patches', `nsh-${version}`);
const cache = path.join(root, 'target', 'nsh-runtime', version);
const checksum = {
  base: 'd5e582977347326a1ef67b09d8311a6fe4473e10c4163370d74d6add97eb5867',
  macos: 'c9b1b33e28ab9c890b037bb5c22523b97db14ae32401e34f2917a610847cb1a5',
  windows: 'aa9c034ca5fdfe3f6316ee28d6ccb55c71decd9761be2630b4ca78aba1452420',
  linux: 'fc0685b642b834bca957727c199a140ec4c5a13d0bc18e804f039554ae353ba4',
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function prepare(name, inputs, build) {
  const hash = createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url)));
  for (const input of inputs) hash.update(readFileSync(input));
  const dest = path.join(cache, `${name}-${hash.digest('hex').slice(0, 20)}`);
  if (!existsSync(dest)) {
    mkdirSync(cache, { recursive: true });
    const stage = mkdtempSync(path.join(cache, `.${name}-`));
    try {
      build(stage);
      try { renameSync(stage, dest); }
      catch (error) { if (!existsSync(dest)) throw error; }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  return dest;
}

function run(tool, args, cwd, env = process.env) {
  execFileSync(tool, args, { cwd, env, windowsHide: true, stdio: 'inherit' });
}

export function applyPatch(stage, patch) {
  // Normalize CRLF so Windows checkouts materialized before `.gitattributes`
  // pinned LF still apply cleanly onto LF crate tarballs and runtime files.
  const input = readFileSync(patch, 'utf8').replace(/\r\n/g, '\n');
  try {
    execFileSync('git', ['apply', '--no-index', '--whitespace=nowarn', '-'], {
      cwd: stage,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(stage) },
      input,
      windowsHide: true,
      stdio: ['pipe', 'inherit', 'inherit'],
    });
  } catch (error) {
    throw new Error(
      `Failed to apply patch ${patch}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export function downloadCrateArchive(
  url,
  archive,
  cwd,
  env = process.env,
  {
    attempts = 3,
    delayMs = 2000,
    runCommand = (cmd, args, workdir, childEnv) => run(cmd, args, workdir, childEnv),
    sleep = sleepSync,
  } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    rmSync(archive, { force: true });
    try {
      runCommand(
        'curl',
        ['--fail', '--location', '--connect-timeout', '30', '--speed-limit', '1024', '--speed-time', '30', '--output', archive, url],
        cwd,
        env,
      );
      return;
    } catch (error) {
      lastError = error;
      rmSync(archive, { force: true });
      if (attempt < attempts) {
        const waitMs = attempt * delayMs;
        console.warn(
          `[nsh-runtime] Downloading ${path.basename(archive)} failed (attempt ${attempt}/${attempts}): ${error instanceof Error ? error.message : String(error)}. Retrying in ${(waitMs / 1000).toFixed(0)}s...`,
        );
        sleep(waitMs);
      }
    }
  }
  throw new Error(
    `Failed to download ${url} after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    { cause: lastError },
  );
}

function crateSource(crate, digest, sourcePatches, env) {
  return prepare(crate, sourcePatches, stage => {
    const filename = `${crate}-${version}.crate`;
    const registry = path.join(env.CARGO_HOME || path.join(homedir(), '.cargo'), 'registry', 'cache');
    const local = existsSync(registry) && readdirSync(registry)
      .map(index => path.join(registry, index, filename)).find(file => existsSync(file));
    const archive = local || path.join(stage, filename);
    if (!local) {
      downloadCrateArchive(`https://static.crates.io/crates/${crate}/${filename}`, archive, stage, env);
    }
    if (sha256(readFileSync(archive)) !== digest) throw new Error(`Checksum mismatch for ${filename}`);
    run('tar', ['-xf', archive, '--strip-components', '1'], stage, env);
    if (!local) rmSync(archive);
    for (const patch of sourcePatches) applyPatch(stage, patch);
  });
}

export function platformSource(platform, env = process.env) {
  return crateSource(`nsh-platform-${platform}`, checksum[platform], [path.join(patches, `${platform}.patch`)], env);
}

// Only the desktop runner needs scheme-scoped TextView menu items.
export function baseSource(env = process.env) {
  return crateSource('nsh-base', checksum.base, [path.join(patches, 'base.patch')], env);
}

function pinnedNsh(env) {
  const nsh = findMatchingNsh({ env });
  if (!nsh) throw new Error(`OpenBitFun requires nsh ${version}. Run pnpm install (or pnpm run nsh:install).`);
  return nsh.binary;
}

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function runAsync(tool, args, cwd, env = process.env, signal) {
  if (signal?.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, { cwd, env, windowsHide: true, stdio: 'inherit' });
    const onAbort = () => {
      if (!child.killed && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.once('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve();
      else reject(new Error(`${tool} ${args.join(' ')} failed (${exitSignal ?? `status ${code ?? 'unknown'}`})`));
    });
  });
}

function componentInstallHint(component) {
  return component === 'web'
    ? ' Retry "nsh component add web", or pass --no-web / set OPENBITFUN_DESKTOP_WEB_UI=off to skip the desktop web bundle.'
    : ` Retry "nsh component add ${component}".`;
}

export function isInstalledComponentCurrent(runtimeDir, component, expectedVersion = version) {
  const dir = path.join(runtimeDir, component);
  if (!existsSync(dir)) return false;
  const recordPath = path.resolve(runtimeDir, '..', 'components', `${component}.json`);
  if (!existsSync(recordPath)) return true;
  try {
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    return typeof record?.version === 'string' && record.version === expectedVersion;
  } catch {
    return false;
  }
}

export function addComponentWithRetry(
  binary,
  component,
  env = process.env,
  {
    attempts = 3,
    delayMs = 3000,
    runtimeDir,
    runCommand = (cmd, args, cwd, childEnv) => run(cmd, args, cwd, childEnv),
    sleep = sleepSync,
  } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (runtimeDir && isInstalledComponentCurrent(runtimeDir, component)) return;
    try {
      runCommand(binary, ['component', 'add', component], root, env);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const waitMs = attempt * delayMs;
        console.warn(
          `[nsh-runtime] Installing NSH component "${component}" failed (attempt ${attempt}/${attempts}): ${error instanceof Error ? error.message : String(error)}. Retrying in ${(waitMs / 1000).toFixed(0)}s...`,
        );
        sleep(waitMs);
      }
    }
  }
  throw new Error(
    `Failed to install NSH component "${component}" after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}.${componentInstallHint(component)}`,
    { cause: lastError },
  );
}

export async function addComponentWithRetryAsync(
  binary,
  component,
  env = process.env,
  {
    attempts = 3,
    delayMs = 3000,
    runtimeDir,
    signal,
    runCommand = (cmd, args, cwd, childEnv, abortSignal) => runAsync(cmd, args, cwd, childEnv, abortSignal),
    sleep = sleepAsync,
  } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal?.aborted) throw new Error('Aborted');
    if (runtimeDir && isInstalledComponentCurrent(runtimeDir, component)) return;
    try {
      await runCommand(binary, ['component', 'add', component], root, env, signal);
      return;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      if (attempt < attempts) {
        const waitMs = attempt * delayMs;
        console.warn(
          `[nsh-runtime] Installing NSH component "${component}" failed (attempt ${attempt}/${attempts}): ${error instanceof Error ? error.message : String(error)}. Retrying in ${(waitMs / 1000).toFixed(0)}s...`,
        );
        await sleep(waitMs, signal);
      }
    }
  }
  throw new Error(
    `Failed to install NSH component "${component}" after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}.${componentInstallHint(component)}`,
    { cause: lastError },
  );
}

function resolveComponentRuntime(component, env) {
  const binary = pinnedNsh(env);
  const runtime = env.NSH_RUNTIME || path.resolve(path.dirname(realpathSync(binary)), '../runtime');
  const dir = path.join(runtime, component);
  return { binary, runtime, dir };
}

function installedComponent(component, env) {
  const { binary, runtime, dir } = resolveComponentRuntime(component, env);
  if (!env.NSH_RUNTIME && !isInstalledComponentCurrent(runtime, component)) {
    addComponentWithRetry(binary, component, env, { runtimeDir: runtime });
  }
  return dir;
}

async function installedComponentAsync(component, env, { signal } = {}) {
  const { binary, runtime, dir } = resolveComponentRuntime(component, env);
  if (!env.NSH_RUNTIME && !isInstalledComponentCurrent(runtime, component)) {
    await addComponentWithRetryAsync(binary, component, env, { runtimeDir: runtime, signal });
  }
  return dir;
}

// NSH 0.10.0 realm.js installs the shim on the same Crypto object on HTTP LAN
// pages. Resolve the browser method before installation to avoid self-recursion.
// Apply the same fix to the source and the prebuilt copy used by nsh package.
function patchWebUuid(file) {
  const source = readFileSync(file, 'utf8');
  const lookup = 'randomUUID: () => nativeCrypto.randomUUID ? nativeCrypto.randomUUID() : randomUUID(),';
  if (!source.includes(lookup)) throw new Error(`Recheck the NSH LAN UUID workaround in ${file}`);
  writeFileSync(file, source.replace(lookup, 'randomUUID: nativeCrypto.randomUUID?.bind(nativeCrypto) ?? randomUUID,'));
}

function stageWebRuntime(source, env, development) {
  const patch = path.join(patches, 'web.patch');
  const wasmFile = development ? 'nsh-dev.wasm' : 'nsh-browser.wasm';
  const inputs = ['nsh.js', 'browser/standard.js', 'browser/bootstrap.js', wasmFile].map(file => path.join(source, file));
  const runtime = prepare(development ? 'web-dev' : 'web', [patch, ...inputs], stage => {
    const web = path.join(stage, 'web');
    cpSync(source, web, { recursive: true });
    applyPatch(web, patch);
    patchWebUuid(path.join(web, 'browser', 'standard.js'));
    patchWebUuid(path.join(web, 'browser', 'bootstrap.js'));
  });
  return { ...env, NSH_RUNTIME: runtime };
}

export function webRuntimeEnv(env = process.env, development = false) {
  const source = installedComponent('web', env);
  return stageWebRuntime(source, env, development);
}

export async function webRuntimeEnvAsync(env = process.env, development = false, { signal } = {}) {
  const source = await installedComponentAsync('web', env, { signal });
  return stageWebRuntime(source, env, development);
}

// Upstream NSH 0.10.0 covers all previous iOS and Android patches.
export function iosRuntimeEnv(env = process.env) {
  return { ...env };
}

// The HarmonyOS adapter is a separately locked NSH module. Give this build
// its own installed copy so other NSH applications keep their upstream module.
export function harmonyRuntimeEnv(env = process.env) {
  const lock = path.join(root, 'src/apps/mobile-nsh/nsh.lock');
  const adapter = JSON.parse(readFileSync(lock, 'utf8')).packages.find(pkg => pkg.name === 'nsh-platform-harmonyos');
  const patch = path.join(patches, 'harmonyos.patch');
  const iconGenerator = path.join(root, 'scripts', 'harmonyos-icon.mjs');
  const mark = path.join(root, 'design-system/packages/ui/src/brand/assets/openbitfun-app-mark.png');
  const home = prepare('harmonyos', [lock, patch, iconGenerator, mark], stage => {
    const url = new URL(adapter.source.slice(4).split('?')[0]);
    const repository = path.join(env.NSH_HOME || path.join(homedir(), '.nsh'), 'nshms', '.git', url.hostname, url.pathname.slice(1));
    const archive = path.join(stage, 'source.tar');
    const args = ['archive', '--format=tar', '-o', archive, adapter.commit];
    try {
      execFileSync('git', ['-C', repository, ...args], { windowsHide: true, stdio: 'pipe' });
    } catch {
      const clone = path.join(stage, 'source');
      run('git', ['init', '--bare', clone], stage, env);
      run('git', ['-C', clone, 'fetch', '--depth=1', url.href, adapter.commit], stage, env);
      run('git', ['-C', clone, ...args], stage, env);
      rmSync(clone, { recursive: true });
    }
    const dest = path.join(stage, 'nshms', adapter.dir);
    mkdirSync(dest, { recursive: true });
    run('tar', ['-xf', archive], dest, env);
    rmSync(archive);
    applyPatch(dest, patch);
    run(process.execPath, [iconGenerator, mark, path.join(dest, 'template/AppScope/resources/base/media')], stage, env);
  });
  return { ...env, NSH_HOME: home };
}

export function androidRuntimeEnv(env = process.env) {
  return { ...env };
}

export function runtimeEnv(target, env = process.env, development = false) {
  switch (target) {
    case 'web': return webRuntimeEnv(env, development);
    case 'android': return androidRuntimeEnv(env);
    case 'harmonyos': return harmonyRuntimeEnv(env);
    case 'ios':
    case 'ios-simulator': return iosRuntimeEnv(env);
    default: throw new Error(`Unsupported NSH target: ${target}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const target = args.indexOf('--target');
  if (target < 0) throw new Error('Specify the NSH target with --target');
  run(pinnedNsh(process.env), args, process.cwd(), runtimeEnv(args[target + 1], process.env, args[0] !== 'package'));
}

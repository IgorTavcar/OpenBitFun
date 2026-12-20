// Stage immutable copies per patch digest so Cargo, other apps and concurrent
// builds stay isolated. Rendering and accessibility follow each native host.
// When upgrading NSH, update `patches/nsh-<version>/` and the crate
// `checksum` table below per `docs/architecture/nsh-frontend.md#upgrading-nsh`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAsset, downloadAssetSync } from './ci/download-asset.mjs';
import { findMatchingNsh, NSH_VERSION, NSH_WEB_ASSET } from './ci/install-nsh.mjs';

const root = path.resolve(import.meta.dirname, '..');
const version = NSH_VERSION.slice(1);
const patches = path.join(root, 'patches', `nsh-${version}`);
const cache = path.join(root, 'target', 'nsh-runtime', version);
const checksum = {
  base: '265ec0e2f37cf71719f59a79d64e295cdf4e4adfbb34c2911d938d3713ee2059',
  macos: 'f2e187e48d44cab9f73ca41b2f68c8f531d268358be4c1ccd54adc73a6d12fe0',
  windows: '284c5b95833ae3dc81a8bd19579da5c2649fe59919dad9bd1fdc3e84cf9efe8f',
  linux: 'f5eee2b4d013b1859e8ba19232bda05c1e4c22b3f7b91b622d1830ffd5a3aa8a',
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

function crateSource(crate, digest, sourcePatches, env) {
  return prepare(crate, sourcePatches, stage => {
    const filename = `${crate}-${version}.crate`;
    const registry = path.join(env.CARGO_HOME || path.join(homedir(), '.cargo'), 'registry', 'cache');
    const local = existsSync(registry) && readdirSync(registry)
      .map(index => path.join(registry, index, filename)).find(file => existsSync(file));
    const archive = local || downloadAssetSync({
      asset: filename, sha256: digest, url: `https://static.crates.io/crates/${crate}/${filename}`,
    }, stage, env);
    if (local && sha256(readFileSync(local)) !== digest) throw new Error(`Checksum mismatch for ${filename}`);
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

function webInputs(development) {
  return ['nsh.js', 'browser/standard.js', 'browser/bootstrap.js', development ? 'nsh-dev.wasm' : 'nsh-browser.wasm'];
}

export function installedWebSource(runtime, development, explicit = false) {
  const source = path.join(runtime, 'web');
  if (!explicit && !isInstalledComponentCurrent(runtime, 'web')) return null;
  const missing = webInputs(development).find(file => !existsSync(path.join(source, file)));
  if (!missing) return source;
  if (explicit) throw new Error(`NSH_RUNTIME is missing ${path.join(source, missing)}. Fix or unset NSH_RUNTIME.`);
  return null;
}

function webSource(env, development) {
  const binary = pinnedNsh(env);
  const runtime = env.NSH_RUNTIME || path.resolve(path.dirname(realpathSync(binary)), '../runtime');
  return installedWebSource(runtime, development, Boolean(env.NSH_RUNTIME));
}

// Prefer a matching installed component. On a cold install, use the release
// archive directly: `nsh component add web` fetches a second checksum file
// with its own trust store. Never modify a shared or read-only NSH install.
function stageWebRuntime(source, archive, env, development) {
  const patch = path.join(patches, 'web.patch');
  const inputs = source ? webInputs(development).map(file => path.join(source, file)) : [archive];
  // Both wasm variants ship in the same verified archive.
  const runtime = prepare(source && development ? 'web-dev' : 'web', [patch, ...inputs], stage => {
    const web = path.join(stage, 'web');
    if (source) cpSync(source, web, { recursive: true });
    else run('tar', ['-xf', archive, '--strip-components', '2', 'nsh/runtime/web'], stage, env);
    applyPatch(web, patch);
  });
  return { ...env, NSH_RUNTIME: runtime };
}

export function webRuntimeEnv(env = process.env, development = false) {
  const source = webSource(env, development);
  const archive = source ? null : downloadAssetSync(NSH_WEB_ASSET, cache, env);
  return stageWebRuntime(source, archive, env, development);
}

export async function webRuntimeEnvAsync(env = process.env, development = false, { signal } = {}) {
  signal?.throwIfAborted();
  const source = webSource(env, development);
  const archive = source ? null : await downloadAsset(NSH_WEB_ASSET, cache, { env, signal });
  signal?.throwIfAborted();
  return stageWebRuntime(source, archive, env, development);
}

// Upstream NSH 0.10.1 covers all previous iOS and Android patches.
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

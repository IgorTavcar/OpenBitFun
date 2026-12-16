// Stage immutable copies per patch digest so Cargo, other apps and concurrent
// builds stay isolated. Rendering and accessibility follow each native host.
// When upgrading NSH, update `NSH_GIT_REV` in `scripts/ci/install-nsh.mjs` and
// `patches/nsh-<version>/` per `docs/architecture/nsh-frontend.md#upgrading-nsh`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildWebRuntime,
  ensureNshCheckout,
  findMatchingNsh,
  NSH_GIT_REPO,
  NSH_GIT_REV,
  NSH_SHORT_REV,
  NSH_VERSION,
} from './ci/install-nsh.mjs';

const root = path.resolve(import.meta.dirname, '..');
const version = NSH_VERSION.slice(1);
const patches = path.join(root, 'patches', `nsh-${version}`);
const cache = path.join(root, 'target', 'nsh-runtime', version);
const installScript = path.join(root, 'scripts', 'ci', 'install-nsh.mjs');

function prepare(name, inputs, build) {
  const hash = createHash('sha256')
    .update(readFileSync(fileURLToPath(import.meta.url)))
    .update(readFileSync(installScript));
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
  // pinned LF still apply cleanly onto LF crate sources and runtime files.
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

/**
 * Stages a single crate from the pinned `longbridge/nsh` Git revision with
 * workspace inheritance intact and sibling `nsh-*` dependencies rewritten back
 * to the pinned Git revision, so Cargo `--config paths=[...]` works with
 * `--locked`, zero lockfile churn, and zero path-override warnings.
 */
function gitCrateSource(crate, sourcePatches, env) {
  const stagedRoot = prepare(crate, sourcePatches, (stage) => {
    const checkout = ensureNshCheckout({ env });
    const gitRef = `git = ${JSON.stringify(NSH_GIT_REPO)}, rev = ${JSON.stringify(NSH_GIT_REV)}`;
    const destCrate = path.join(stage, 'crates', crate);
    mkdirSync(path.join(stage, 'crates'), { recursive: true });
    cpSync(path.join(checkout, 'crates', crate), destCrate, { recursive: true });

    let rootToml = readFileSync(path.join(checkout, 'Cargo.toml'), 'utf8');
    rootToml = rootToml.replace(/path\s*=\s*"crates\/[^"]+"/g, gitRef);
    rootToml = rootToml.replace(/^members\s*=\s*\[[\s\S]*?\]/m, `members = ["crates/${crate}"]`);
    rootToml = rootToml.replace(/^exclude\s*=\s*\[[\s\S]*?\]/m, '');
    rootToml = rootToml.replace(/^default-members\s*=\s*\[[\s\S]*?\]/m, '');
    rootToml = rootToml.replace(/\n\[patch\.[\s\S]*$/m, '\n');
    writeFileSync(path.join(stage, 'Cargo.toml'), rootToml);

    const crateTomlPath = path.join(destCrate, 'Cargo.toml');
    let crateToml = readFileSync(crateTomlPath, 'utf8');
    crateToml = crateToml.replace(/path\s*=\s*"\.\.\/[^"]+"/g, gitRef);
    writeFileSync(crateTomlPath, crateToml);

    for (const patch of sourcePatches) applyPatch(destCrate, patch);
  });
  return path.join(stagedRoot, 'crates', crate);
}

export function platformSource(platform, env = process.env) {
  return gitCrateSource(`nsh-platform-${platform}`, [path.join(patches, `${platform}.patch`)], env);
}

// Only the desktop runner needs scheme-scoped TextView menu items.
export function baseSource(env = process.env) {
  return gitCrateSource('nsh-base', [path.join(patches, 'base.patch')], env);
}

function pinnedNsh(env) {
  const nsh = findMatchingNsh({ env });
  if (!nsh) throw new Error(`OpenBitFun requires nsh ${version}. Run pnpm install (or pnpm run nsh:install).`);
  return nsh.binary;
}

function installedWebComponent(env, wasmFile) {
  if (env.NSH_RUNTIME) {
    const dir = path.join(env.NSH_RUNTIME, 'web');
    if (existsSync(path.join(dir, wasmFile))) return dir;
  }
  const nsh = findMatchingNsh({ env });
  if (nsh) {
    const rootDir = path.resolve(path.dirname(realpathSync(nsh.binary)), '..');
    const dir = path.join(rootDir, 'runtime', 'web');
    const recordPath = path.join(rootDir, 'components', 'web.json');
    let matchesRev = false;
    if (existsSync(recordPath)) {
      try {
        matchesRev = JSON.parse(readFileSync(recordPath, 'utf8'))?.commit === NSH_SHORT_REV;
      } catch {
        matchesRev = false;
      }
    }
    if (matchesRev && existsSync(path.join(dir, wasmFile))) return dir;
  }
  return null;
}

// NSH realm.js installs the shim on the same Crypto object on HTTP LAN pages.
// Resolve the browser method before installation to avoid self-recursion.
// Apply the same fix to the source and the prebuilt copy used by nsh package.
function patchWebUuid(file) {
  const source = readFileSync(file, 'utf8');
  const lookup = 'randomUUID: () => nativeCrypto.randomUUID ? nativeCrypto.randomUUID() : randomUUID(),';
  if (!source.includes(lookup)) throw new Error(`Recheck the NSH LAN UUID workaround in ${file}`);
  writeFileSync(file, source.replace(lookup, 'randomUUID: nativeCrypto.randomUUID?.bind(nativeCrypto) ?? randomUUID,'));
}

export function webRuntimeEnv(env = process.env, development = false) {
  const patch = path.join(patches, 'web.patch');
  const wasmFile = development ? 'nsh-dev.wasm' : 'nsh-browser.wasm';
  const name = development ? 'web-dev' : 'web';

  // When an explicit NSH_RUNTIME override is set, include its files in the hash
  // so custom runtimes never collide with the cached source-built runtime.
  if (env.NSH_RUNTIME) {
    const source = path.join(env.NSH_RUNTIME, 'web');
    const inputs = ['nsh.js', 'browser/standard.js', 'browser/bootstrap.js', wasmFile].map(file => path.join(source, file));
    const runtime = prepare(`${name}-override`, [patch, ...inputs], stage => {
      const web = path.join(stage, 'web');
      cpSync(source, web, { recursive: true });
      applyPatch(web, patch);
      patchWebUuid(path.join(web, 'browser', 'standard.js'));
      patchWebUuid(path.join(web, 'browser', 'bootstrap.js'));
    });
    return { ...env, NSH_RUNTIME: runtime };
  }

  // Deterministic directory under `target/nsh-runtime/<version>/` so CI cache
  // hits skip both wasm compilation and LLVM installation completely.
  const runtime = prepare(name, [patch], stage => {
    const web = path.join(stage, 'web');
    const prebuilt = installedWebComponent(env, wasmFile);
    if (prebuilt) {
      cpSync(prebuilt, web, { recursive: true });
    } else {
      const upstreamDir = path.join(cache, 'web-upstream');
      buildWebRuntime({ destDir: upstreamDir, development, env });
      cpSync(upstreamDir, web, { recursive: true });
    }
    applyPatch(web, patch);
    patchWebUuid(path.join(web, 'browser', 'standard.js'));
    patchWebUuid(path.join(web, 'browser', 'bootstrap.js'));
  });
  return { ...env, NSH_RUNTIME: runtime };
}

export async function webRuntimeEnvAsync(env = process.env, development = false) {
  return webRuntimeEnv(env, development);
}

// Upstream NSH main covers all previous iOS and Android patches.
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

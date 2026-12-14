// NSH 0.9.0 consults the OS again below TSX (including style and layout
// transitions). Apply the product policy at its platform input. Stage immutable
// copies per patch digest so Cargo, other apps and concurrent builds stay isolated.
// When upgrading NSH, update `patches/nsh-<version>/` and the crate
// `checksum` table below per `docs/architecture/nsh-frontend.md#upgrading-nsh`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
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
  core: 'd347b52ef47ca3de1bbc95f616f3409116e7bc710b8ad2bd2f6865f7e12d599f',
  base: '4f3ae811d476a63b86f9f72e9faeb79fb5142905aa56fc1a1226dc3cacb9225f',
  macos: 'c227159a9ceec5acacb2e15b47e7dd87a8aa16650d73587be4f987dbaa2c8203',
  windows: 'cc4854f4c7d23fa6d0633adafcb60abbeeb3c626470ae142f008a3dc2018c999',
  linux: '7bb86716ab993e9cfe562cfe9b3fcf135b80d16f7a0d7db8304ed9dda071d9b6',
  ios: 'b5c3830e58c3af4f202e429f36f591ec7bdced92b1aaba8752c3488c73ce13d3',
  android: 'e240772e6249019b0b6a900803326262e86dcabfe9c6616b2bfd1d7dbd3af55f',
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
    const archive = local || path.join(stage, filename);
    if (!local) run('curl', ['--fail', '--location', '--retry', '3', '--output', archive,
      `https://static.crates.io/crates/${crate}/${filename}`], stage, env);
    if (sha256(readFileSync(archive)) !== digest) throw new Error(`Checksum mismatch for ${filename}`);
    run('tar', ['-xf', archive, '--strip-components', '1'], stage, env);
    if (!local) rmSync(archive);
    for (const patch of sourcePatches) applyPatch(stage, patch);
  });
}

export function platformSource(platform, env = process.env) {
  return crateSource(`nsh-platform-${platform}`, checksum[platform], [path.join(patches, platform + '.patch')], env);
}

// Shared scroll-physics fixes (`wheel_glide` ease-out curve and stall-free
// wheel settle) apply to every native desktop and mobile runner.
export function coreSource(env = process.env) {
  return crateSource('nsh-core', checksum.core, [path.join(patches, 'core.patch')], env);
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

function installedComponent(component, env) {
  const binary = pinnedNsh(env);
  const runtime = env.NSH_RUNTIME || path.resolve(path.dirname(realpathSync(binary)), '../runtime');
  const dir = path.join(runtime, component);
  if (!existsSync(dir) && !env.NSH_RUNTIME) run(binary, ['component', 'add', component], root, env);
  return dir;
}

// NSH 0.9.0 realm.js installs the shim on the same Crypto object on HTTP LAN
// pages. Resolve the browser method before installation to avoid self-recursion.
// Apply the same fix to the source and the prebuilt copy used by nsh package.
function patchWebUuid(file) {
  const source = readFileSync(file, 'utf8');
  const lookup = 'randomUUID: () => nativeCrypto.randomUUID ? nativeCrypto.randomUUID() : randomUUID(),';
  if (!source.includes(lookup)) throw new Error(`Recheck the NSH LAN UUID workaround in ${file}`);
  writeFileSync(file, source.replace(lookup, 'randomUUID: nativeCrypto.randomUUID?.bind(nativeCrypto) ?? randomUUID,'));
}

export function webRuntimeEnv(env, development = false) {
  const source = installedComponent('web', env);
  const patch = path.join(patches, 'web.patch');
  const module = development ? 'nsh-dev.wasm' : 'nsh-browser.wasm';
  const inputs = ['nsh.js', 'browser/standard.js', 'browser/bootstrap.js', module].map(file => path.join(source, file));
  const runtime = prepare(development ? 'web-dev' : 'web', [patch, ...inputs], stage => {
    const web = path.join(stage, 'web');
    cpSync(source, web, { recursive: true });
    applyPatch(web, patch);
    patchWebUuid(path.join(web, 'browser', 'standard.js'));
    patchWebUuid(path.join(web, 'browser', 'bootstrap.js'));
  });
  return { ...env, NSH_RUNTIME: runtime };
}

export async function webRuntimeEnvAsync(env, development = false) {
  return webRuntimeEnv(env, development);
}

// Generated mobile crates are built by NSH itself. A config file keeps paths
// with spaces out of the shell, and the CARGO_ key invalidates NSH's own
// native artifact fingerprint when the staged crate changes.
function mobileCargoEnv(env, paths) {
  const wrapper = prepare('mobile-cargo-' + sha256(paths.join('\n')).slice(0, 16), [], stage => {
    writeFileSync(path.join(stage, 'paths.toml'), `paths = ${JSON.stringify(paths)}\n`);
    writeFileSync(path.join(stage, 'cargo'), '#!/bin/sh\nexec "$OPENBITFUN_CARGO" --config "$CARGO_OPENBITFUN_NSH_CONFIG" "$@"\n', { mode: 0o755 });
    writeFileSync(path.join(stage, 'cargo.cmd'), '@echo off\r\n"%OPENBITFUN_CARGO%" --config "%CARGO_OPENBITFUN_NSH_CONFIG%" %*\r\n');
  });
  return { ...env, CARGO: path.join(wrapper, process.platform === 'win32' ? 'cargo.cmd' : 'cargo'),
    OPENBITFUN_CARGO: env.CARGO || 'cargo', CARGO_OPENBITFUN_NSH_CONFIG: path.join(wrapper, 'paths.toml') };
}

export function iosRuntimeEnv(env) {
  return mobileCargoEnv(env, [coreSource(env), platformSource('ios', env)]);
}

// The HarmonyOS adapter is a separately locked NSH module. Give this build
// its own installed copy so other NSH applications keep their upstream module.
export function harmonyRuntimeEnv(env) {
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

export function androidRuntimeEnv(env) {
  const source = platformSource('android', env);
  const animator = path.join(patches, 'FrameAnimator.java');
  const runtime = prepare('dex', [path.join(patches, 'android.patch'), animator], stage => {
    const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || (process.platform === 'win32'
      ? path.join(env.LOCALAPPDATA, 'Android/Sdk') : path.join(homedir(), process.platform === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk'));
    const jar = path.join(sdk, 'platforms/android-35/android.jar');
    const build = readdirSync(path.join(sdk, 'build-tools')).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
    const jdk = name => env.JAVA_HOME ? path.join(env.JAVA_HOME, 'bin', name) : name;
    const classes = path.join(stage, 'classes');
    mkdirSync(classes);
    const java = path.join(source, 'java');
    const files = readdirSync(java, { recursive: true }).filter(file => file.endsWith('.java')).map(file => path.join(java, file));
    // javac argument files handle source paths with spaces and Windows command length limits.
    writeFileSync(path.join(stage, 'sources.txt'), [...files, animator].map(file => JSON.stringify(file)).join('\n'));
    run(jdk('javac'), ['--release', '17', '-encoding', 'UTF-8', '-classpath', jar, '-d', classes, '@sources.txt'], stage, env);
    run(jdk('jar'), ['cf', 'classes.jar', '-C', classes, '.'], stage, env);
    run(jdk('java'), ['-cp', path.join(sdk, 'build-tools', build, 'lib/d8.jar'), 'com.android.tools.r8.D8',
      '--min-api', '26', '--lib', jar, '--output', stage, 'classes.jar'], stage, env);
    // NSH enumerates these ABI directories, builds the app’s own libnsh.so for
    // each requested ABI, and copies our dex into the package.
    for (const mode of ['dev', 'release']) {
      const dest = path.join(stage, 'android', mode);
      for (const abi of ['arm64-v8a', 'armeabi-v7a', 'x86_64']) mkdirSync(path.join(dest, 'lib', abi), { recursive: true });
      copyFileSync(path.join(stage, 'classes.dex'), path.join(dest, 'classes.dex'));
    }
    for (const file of ['classes', 'classes.jar', 'classes.dex', 'sources.txt']) rmSync(path.join(stage, file), { recursive: true });
  });
  return mobileCargoEnv({ ...env, NSH_RUNTIME: runtime }, [coreSource(env), source]);
}

export function runtimeEnv(target, env, development = false) {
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

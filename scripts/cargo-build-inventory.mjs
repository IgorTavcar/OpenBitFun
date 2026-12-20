// Cargo emits compiler-artifact for fresh units too. Keep the last successful
// build's inventory beside its profile so GC can also protect reused outputs.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const inventoryName = '.openbitfun-cargo-inventory-v1.json';
const hashPattern = /^[0-9a-f]{16}$/;
const unpublishedProfiles = new Set();
let managedBuildDirCargoCache;

/**
 * Returns true when the active `cargo` binary manages its own shared build
 * directory outside `./target` (e.g. `huacnlee/cargo`), in which case local
 * `./target` does not hold `deps/` or `.fingerprint/` for OpenBitFun's GC.
 */
export function isManagedBuildDirCargo() {
  if (managedBuildDirCargoCache !== undefined) return managedBuildDirCargoCache;
  const result = spawnSync('cargo', ['-V'], { encoding: 'utf8', windowsHide: true });
  managedBuildDirCargoCache = result.status === 0 && String(result.stdout ?? '').includes('huacnlee/cargo');
  return managedBuildDirCargoCache;
}

export function readCargoInventory(profileDir) {
  if (unpublishedProfiles.has(resolve(profileDir))) throw new Error('Cargo inventory was not published');
  const source = readFileSync(join(profileDir, inventoryName), 'utf8');
  const data = JSON.parse(source);
  if (!data || !Array.isArray(data.hashes) || !data.hashes.length ||
      !data.hashes.every(hash => typeof hash === 'string' && hashPattern.test(hash)) ||
      !Array.isArray(data.crates) || !data.crates.length ||
      !data.crates.every(name => typeof name === 'string' && name.length) ||
      typeof data.rootPackage !== 'string' || !data.rootPackage) {
    throw new Error('Incomplete Cargo build inventory');
  }
  return { hashes: new Set(data.hashes), crates: new Set(data.crates), rootPackage: data.rootPackage, source };
}

function artifactHash(path, profileDir) {
  const parent = dirname(path);
  if (parent === join(profileDir, 'deps')) return /-([0-9a-f]{16})(?:\.|$)/.exec(basename(path))?.[1];
  if (dirname(parent) === join(profileDir, 'build')) return /-([0-9a-f]{16})$/.exec(basename(parent))?.[1];
}

export async function buildWithCargoInventory(args, { cwd, env, profileDir, rootPackage }) {
  const cargoArgs = [...args, '--message-format=json-render-diagnostics'];
  console.log(`$ cargo ${cargoArgs.join(' ')}`);
  const child = spawn('cargo', cargoArgs, { cwd, env, stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true });
  const hashes = new Set();
  const crates = new Set();
  const executables = new Map();
  let finished = false;
  let complete = true;
  function recordOutput(path) {
    const hash = artifactHash(path, profileDir);
    if (hash) {
      hashes.add(hash);
    } else if (dirname(path) !== profileDir) {
      // Cross-builds can also report host tools outside the target profile.
      // GC never scans that host directory.
      const hostDir = args.includes('--target') && join(dirname(dirname(profileDir)), basename(profileDir));
      if (!hostDir || !artifactHash(path, hostDir)) complete = false;
    }
    // Top-level copies carry no hash. GC protects the entire root package.
  }

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'build-finished') finished = msg.success;
      if (msg.reason === 'compiler-artifact') {
        crates.add(msg.target.name.replaceAll('-', '_'));
        if (typeof msg.executable === 'string' && msg.executable) {
          executables.set(msg.target.name, msg.executable);
        }
        if (!msg.filenames.length) complete = false;
        for (const path of msg.filenames) recordOutput(path);
      }
      if (msg.reason === 'build-script-executed') recordOutput(msg.out_dir);
    } catch {
      console.log(line);
      complete = false;
    }
  });
  const [code, signal] = await once(child, 'close');
  if (code !== 0) throw new Error(`cargo ${args.join(' ')} failed (status ${code ?? signal})`);

  // An unsupported output layout invalidates the inventory for this build.
  // Publishing null also prevents GC from mistaking an older build for it.
  // A relink can change loose debug objects while Cargo reports identical
  // unit hashes. Let a concurrent GC detect every successful publication.
  const buildId = randomUUID();
  const inventory = complete && finished && hashes.size && crates.size
    ? { hashes: [...hashes], crates: [...crates], rootPackage, buildId } : null;
  const dest = join(profileDir, inventoryName);
  if (inventory === null && !existsSync(dest)) {
    unpublishedProfiles.delete(resolve(profileDir));
    return { executables, inventory };
  }
  const temp = `${dest}.${buildId}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(inventory));
    renameSync(temp, dest);
    unpublishedProfiles.delete(resolve(profileDir));
  } catch (error) {
    unpublishedProfiles.add(resolve(profileDir));
    console.warn(`[target-gc] Cannot publish inventory for ${profileDir}: ${error.message}`);
    try {
      rmSync(temp, { force: true });
      rmSync(dest, { force: true });
    } catch (cleanupError) {
      console.warn(`[target-gc] Cannot invalidate inventory for ${profileDir}: ${cleanupError.message}`);
    }
  }
  return { executables, inventory };
}

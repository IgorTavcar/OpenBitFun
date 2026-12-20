#!/usr/bin/env node
// Deterministic cache key calculation, workspace-artifact cleanup, and
// superseded-entry pruning for Rust release packaging workflows.
//
// Usage:
//   node scripts/ci/rust-release-cache.mjs key --scope <desktop|linux-binaries|cli> --platform <name> [--target <triple>] [--include-runner] [--rustflags <flags>]
//   node scripts/ci/rust-release-cache.mjs clean [--target <triple>] [--include-runner]
//   node scripts/ci/rust-release-cache.mjs prune --prefix <prefix> --keep <key>

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function option(args, name) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * Extracts only third-party package blocks (those with a `source = ` field)
 * from a Cargo.lock string so workspace version bumps (`set-build-version.mjs`
 * rewriting `2.0.0` -> `2.0.0-beta.2` / `2.0.0-nightly.*`) do not bust the
 * third-party Rust compiler cache.
 */
export function extractThirdPartyLockEntries(lockContent) {
  const blocks = lockContent.split(/\r?\n\[\[package\]\]\r?\n/);
  const entries = [];
  for (let i = 1; i < blocks.length; i += 1) {
    const block = blocks[i];
    const source = block.match(/^source\s*=\s*"([^"]+)"/m)?.[1];
    if (!source) continue;
    const name = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1] ?? '';
    const version = block.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? '';
    const checksum = block.match(/^checksum\s*=\s*"([^"]+)"/m)?.[1] ?? '';
    entries.push(`${name}@${version}|${source}|${checksum}`);
  }
  entries.sort();
  return entries;
}

/**
 * Extracts `[profile.release*]` sections from a Cargo.toml string so profile
 * edits invalidate the compiler cache while unrelated version or metadata edits
 * do not.
 */
export function extractReleaseProfiles(cargoTomlContent) {
  const lines = cargoTomlContent.split(/\r?\n/);
  const kept = [];
  let inReleaseProfile = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inReleaseProfile = /^\[profile\.release(?:\b|\.)/.test(trimmed);
    }
    if (inReleaseProfile && trimmed !== '' && !trimmed.startsWith('#')) {
      kept.push(trimmed);
    }
  }
  return kept.join('\n');
}

function collectFilesSorted(dir, prefix = '', out = []) {
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesSorted(full, rel, out);
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out;
}

export function buildTargetCachePaths({ target = '', includeRunner = false, runnerOnly = false } = {}) {
  const bases = runnerOnly
    ? ['target/desktop-nsh-runner']
    : includeRunner
      ? ['target', 'target/desktop-nsh-runner']
      : ['target'];
  const paths = [];
  for (const base of bases) {
    paths.push(`${base}/release/deps`, `${base}/release/build`, `${base}/release/.fingerprint`);
    if (target) {
      paths.push(
        `${base}/${target}/release/deps`,
        `${base}/${target}/release/build`,
        `${base}/${target}/release/.fingerprint`,
      );
    }
  }
  return paths;
}

export function computeRustCacheKeys({
  rootDir = ROOT,
  scope,
  platform,
  target = '',
  includeRunner = false,
  rustflags = '',
  os = process.platform,
  rustcVersion = '',
} = {}) {
  if (!scope || !platform) {
    throw new Error('Both --scope and --platform are required');
  }
  const rustcInfo =
    rustcVersion ||
    execFileSync('rustc', ['-vV'], { cwd: rootDir, encoding: 'utf8', windowsHide: true }).trim();

  const cargoConfigPath = path.join(rootDir, '.cargo', 'config.toml');
  const cargoConfigBytes = existsSync(cargoConfigPath) ? readFileSync(cargoConfigPath) : null;

  const envHash = createHash('sha256');
  envHash.update(`rustc:\n${rustcInfo}\n`);
  envHash.update(`target:${target}\n`);
  envHash.update(`rustflags:${rustflags}\n`);
  const rootToml = path.join(rootDir, 'Cargo.toml');
  if (existsSync(rootToml)) {
    envHash.update(`root-release-profile:\n${extractReleaseProfiles(readFileSync(rootToml, 'utf8'))}\n`);
  }
  if (cargoConfigBytes) {
    envHash.update('cargo-config:\n');
    envHash.update(cargoConfigBytes);
    envHash.update('\n');
  }
  const envDigest = envHash.digest('hex').slice(0, 12);

  const rootLock = path.join(rootDir, 'Cargo.lock');
  const rootLockEntries = existsSync(rootLock)
    ? extractThirdPartyLockEntries(readFileSync(rootLock, 'utf8')).join('\n')
    : '';
  const rootLockHash = createHash('sha256');
  rootLockHash.update('root-lock:\n');
  rootLockHash.update(rootLockEntries);
  rootLockHash.update('\n');
  const rootLockDigest = rootLockHash.digest('hex').slice(0, 16);

  let runnerKey = '';
  let runnerRestoreKey = '';
  let runnerPaths = [];
  const registryLockHash = createHash('sha256');
  registryLockHash.update('root-lock:\n');
  registryLockHash.update(rootLockEntries);
  registryLockHash.update('\n');

  if (includeRunner) {
    const runnerEnvHash = createHash('sha256');
    runnerEnvHash.update(`rustc:\n${rustcInfo}\n`);
    runnerEnvHash.update(`target:${target}\n`);
    runnerEnvHash.update(`rustflags:${rustflags}\n`);
    const runnerToml = path.join(rootDir, 'src', 'apps', 'desktop-nsh', 'native', 'Cargo.toml');
    if (existsSync(runnerToml)) {
      runnerEnvHash.update(`runner-release-profile:\n${extractReleaseProfiles(readFileSync(runnerToml, 'utf8'))}\n`);
    }
    if (cargoConfigBytes) {
      runnerEnvHash.update('cargo-config:\n');
      runnerEnvHash.update(cargoConfigBytes);
      runnerEnvHash.update('\n');
    }
    const runnerEnvDigest = runnerEnvHash.digest('hex').slice(0, 12);

    const runnerLockHash = createHash('sha256');
    const runnerLock = path.join(rootDir, 'src', 'apps', 'desktop-nsh', 'native', 'Cargo.lock');
    if (existsSync(runnerLock)) {
      const entries = extractThirdPartyLockEntries(readFileSync(runnerLock, 'utf8')).join('\n');
      runnerLockHash.update('runner-lock:\n');
      runnerLockHash.update(entries);
      runnerLockHash.update('\n');
      registryLockHash.update('runner-lock:\n');
      registryLockHash.update(entries);
      registryLockHash.update('\n');
    }
    const motionRuntime = path.join(rootDir, 'scripts', 'nsh-motion-runtime.mjs');
    if (existsSync(motionRuntime)) {
      runnerLockHash.update('nsh-motion-runtime:\n');
      runnerLockHash.update(readFileSync(motionRuntime));
      runnerLockHash.update('\n');
    }
    for (const file of collectFilesSorted(path.join(rootDir, 'patches'))) {
      runnerLockHash.update(`patch:${file.rel}\0`);
      runnerLockHash.update(readFileSync(file.full));
      runnerLockHash.update('\0');
    }
    const runnerLockDigest = runnerLockHash.digest('hex').slice(0, 16);
    runnerRestoreKey = `rust-runner-v2-${platform}-${runnerEnvDigest}-`;
    runnerKey = `${runnerRestoreKey}${runnerLockDigest}`;
    runnerPaths = buildTargetCachePaths({ target, runnerOnly: true });
  }

  const registryLockDigest = registryLockHash.digest('hex').slice(0, 16);
  const osLabel = os === 'win32' ? 'windows' : os === 'darwin' ? 'macos' : 'linux';
  const registryRestoreKey = `cargo-registry-v1-${osLabel}-`;
  const registryKey = `${registryRestoreKey}${registryLockDigest}`;
  const targetRestoreKey = `rust-${scope}-v2-${platform}-${envDigest}-`;
  const targetKey = `${targetRestoreKey}${rootLockDigest}`;
  const targetPaths = buildTargetCachePaths({ target });

  return {
    registryKey,
    registryRestoreKey,
    targetKey,
    targetRestoreKey,
    targetPaths,
    runnerKey,
    runnerRestoreKey,
    runnerPaths,
  };
}

function listWorkspacePackageCrateNames(rootDir = ROOT) {
  const names = new Set(['openbitfun_nsh_native', 'openbitfun_nsh']);
  try {
    const raw = execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
      cwd: rootDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    const metadata = JSON.parse(raw);
    for (const pkg of metadata.packages ?? []) {
      names.add(pkg.name.replaceAll('-', '_'));
      for (const target of pkg.targets ?? []) {
        if (target.name) {
          names.add(target.name.replaceAll('-', '_'));
        }
      }
    }
  } catch (error) {
    console.warn(`[rust-cache] cargo metadata failed; falling back to prefix cleanup: ${error.message}`);
  }
  return names;
}

export function matchesWorkspaceArtifact(entryName, crateNames) {
  const stripped = entryName.replace(/^lib/, '');
  const hashMatch = stripped.match(/^([a-zA-Z0-9_-]+)-[0-9a-f]{16}(?:$|\.)/);
  const candidate = hashMatch ? hashMatch[1] : stripped.split('.')[0];
  const normalized = candidate.replaceAll('-', '_');
  return crateNames.has(normalized) || normalized.startsWith('openbitfun_');
}

function measureBytes(entryPath) {
  if (!existsSync(entryPath)) return 0;
  const stat = lstatSync(entryPath);
  if (stat.isFile() || stat.isSymbolicLink()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  for (const child of readdirSync(entryPath, { withFileTypes: true })) {
    total += measureBytes(path.join(entryPath, child.name));
  }
  return total;
}

function pruneDebugSymbolsRecursive(dir, stats) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name.endsWith('.pdb') || entry.name.endsWith('.dSYM')) {
      stats.removedBytes += measureBytes(full);
      rmSync(full, { recursive: true, force: true });
      stats.removedEntries += 1;
      continue;
    }
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      pruneDebugSymbolsRecursive(full, stats);
    }
  }
}

/**
 * Removes volatile workspace crate outputs and debug symbols from cached Cargo
 * target subdirectories (supporting both legacy `deps/.fingerprint/build` and
 * Cargo 1.100+ `build/<pkg-name>/<unit-id>/` v2 layout) while retaining all
 * compiled third-party crates, proc-macros, build-script outputs, and vendored
 * third_party/* crates.
 */
export function cleanWorkspaceArtifacts({
  rootDir = ROOT,
  target = '',
  includeRunner = false,
  runnerOnly = false,
  crateNames = null,
} = {}) {
  const names = crateNames ?? listWorkspacePackageCrateNames(rootDir);
  const relPaths = buildTargetCachePaths({ target, includeRunner, runnerOnly });
  const stats = { removedEntries: 0, removedBytes: 0, retainedBytes: 0, samples: [] };

  for (const rel of relPaths) {
    const dir = path.join(rootDir, rel);
    if (!existsSync(dir)) continue;
    const isDeps = rel.endsWith('/deps');
    const isBuild = rel.endsWith('/build');
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const shouldRemove =
        matchesWorkspaceArtifact(entry.name, names) ||
        ((isDeps || isBuild) && (entry.name.endsWith('.pdb') || entry.name.endsWith('.dSYM')));
      if (shouldRemove) {
        stats.removedBytes += measureBytes(full);
        rmSync(full, { recursive: true, force: true });
        stats.removedEntries += 1;
      } else {
        if (isBuild && entry.isDirectory() && !entry.isSymbolicLink()) {
          pruneDebugSymbolsRecursive(full, stats);
        }
        if (stats.samples.length < 8) {
          stats.samples.push(`${rel}/${entry.name}`);
        }
        stats.retainedBytes += measureBytes(full);
      }
    }
  }

  return stats;
}

export async function pruneSupersededCaches({
  token = process.env.GH_TOKEN,
  repository = process.env.GITHUB_REPOSITORY,
  ref = process.env.GITHUB_REF || '',
  prefix,
  keep,
  fetchImpl = fetch,
} = {}) {
  if (!token || !repository || !prefix || !keep) {
    throw new Error('prune requires GH_TOKEN, GITHUB_REPOSITORY, --prefix, and --keep');
  }
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  const url = `https://api.github.com/repos/${repository}/actions/caches?per_page=100&key=${encodeURIComponent(prefix)}`;
  const response = await fetchImpl(url, { headers });
  if (!response.ok) {
    throw new Error(`cache list failed (${response.status}): ${await response.text()}`);
  }
  const body = await response.json();
  const stale = (body.actions_caches ?? []).filter((entry) => {
    if (!entry.key?.startsWith(prefix) || entry.key === keep) return false;
    if (ref && entry.ref && entry.ref !== ref) return false;
    return true;
  });
  let deleted = 0;
  for (const entry of stale) {
    const res = await fetchImpl(`https://api.github.com/repos/${repository}/actions/caches/${entry.id}`, {
      method: 'DELETE',
      headers,
    });
    if (res.ok || res.status === 404) {
      deleted += 1;
      console.log(`[rust-cache] pruned ${entry.key} (${entry.ref ?? 'unknown ref'}): ${res.status}`);
    } else {
      console.warn(`[rust-cache] failed to prune ${entry.key}: ${res.status}`);
    }
  }
  console.log(`[rust-cache] kept ${keep}, pruned ${deleted}/${stale.length} superseded entries`);
  return { deleted, matched: stale.length };
}

function writeGithubOutputs(outputs, outputFile = process.env.GITHUB_OUTPUT) {
  if (!outputFile) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    if (String(value).includes('\n')) {
      const marker = 'RUST_CACHE_EOF';
      lines.push(`${key}<<${marker}\n${value}\n${marker}\n`);
    } else {
      lines.push(`${key}=${value}\n`);
    }
  }
  appendFileSync(outputFile, lines.join(''), 'utf8');
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'key') {
    const scope = option(args, 'scope');
    const platform = option(args, 'platform');
    const target = option(args, 'target') ?? '';
    const includeRunner = args.includes('--include-runner');
    const rustflags = option(args, 'rustflags') ?? process.env.RUSTFLAGS ?? process.env.CARGO_ENCODED_RUSTFLAGS ?? '';
    const keys = computeRustCacheKeys({ scope, platform, target, includeRunner, rustflags });
    writeGithubOutputs({
      registry_key: keys.registryKey,
      registry_restore_key: keys.registryRestoreKey,
      target_key: keys.targetKey,
      target_restore_key: keys.targetRestoreKey,
      target_paths: keys.targetPaths.join('\n'),
      runner_key: keys.runnerKey,
      runner_restore_key: keys.runnerRestoreKey,
      runner_paths: keys.runnerPaths.join('\n'),
    });
    console.log(`[rust-cache] registry key: ${keys.registryKey}`);
    console.log(`[rust-cache] target key:   ${keys.targetKey}`);
    if (keys.runnerKey) {
      console.log(`[rust-cache] runner key:   ${keys.runnerKey}`);
    }
    return;
  }

  if (command === 'clean') {
    const target = option(args, 'target') ?? '';
    const includeRunner = args.includes('--include-runner');
    const runnerOnly = args.includes('--runner-only');
    const { removedEntries, removedBytes, retainedBytes, samples } = cleanWorkspaceArtifacts({
      target,
      includeRunner,
      runnerOnly,
    });
    const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(1);
    console.log(
      `[rust-cache] cleaned ${removedEntries} workspace entries (${mb(removedBytes)} MiB removed, ${mb(retainedBytes)} MiB retained for cache)`,
    );
    if (removedEntries === 0 && retainedBytes > 0 && samples.length > 0) {
      console.log(`[rust-cache] retained sample entries: ${samples.join(', ')}`);
    }
    return;
  }

  if (command === 'prune') {
    const prefix = option(args, 'prefix');
    const keep = option(args, 'keep');
    await pruneSupersededCaches({ prefix, keep });
    return;
  }

  throw new Error(`Unknown command: ${command ?? '(none)'}. Expected key, clean, or prune.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[rust-cache] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

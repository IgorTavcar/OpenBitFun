#!/usr/bin/env node
// Finds a Python 3.11+ interpreter with pip for macOS DMG packaging.
// `python3` on PATH is often an older python.org or Xcode build even when a
// compatible Homebrew, pyenv, or uv interpreter is already installed.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MIN_PYTHON = Object.freeze({ major: 3, minor: 11 });
const MAX_SEARCH_MINOR = 16;

function pythonMinors() {
  const minors = [];
  for (let minor = MAX_SEARCH_MINOR; minor >= MIN_PYTHON.minor; minor -= 1) {
    minors.push(minor);
  }
  return minors;
}

function run(executable, args, env) {
  return spawnSync(executable, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 15_000,
    windowsHide: true,
  });
}

function unique(paths) {
  const seen = new Set();
  const result = [];
  for (const candidate of paths) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
  }
  return result;
}

function findOnPath(name, pathValue) {
  for (const dir of (pathValue || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function pathCandidates(pathValue) {
  const names = ['python3', ...pythonMinors().map((minor) => `python3.${minor}`)];
  const found = [];
  for (const name of names) {
    const candidate = findOnPath(name, pathValue);
    if (candidate) found.push(candidate);
  }
  return found;
}

export function defaultWellKnownPythons(home = homedir(), env = process.env) {
  const candidates = [];
  for (const minor of pythonMinors()) {
    const version = `3.${minor}`;
    candidates.push(
      `/opt/homebrew/bin/python${version}`,
      `/opt/homebrew/opt/python@${version}/bin/python${version}`,
      `/usr/local/bin/python${version}`,
      `/Library/Frameworks/Python.framework/Versions/${version}/bin/python3`,
    );
  }

  const pyenvRoot = env.PYENV_ROOT || path.join(home, '.pyenv');
  const versionsDir = path.join(pyenvRoot, 'versions');
  if (existsSync(versionsDir)) {
    for (const entry of readdirSync(versionsDir).sort().reverse()) {
      candidates.push(path.join(versionsDir, entry, 'bin', 'python3'));
    }
  }
  return candidates.filter((candidate) => existsSync(candidate));
}

export function inspectPython(executable, env = process.env) {
  if (!executable || !existsSync(executable)) {
    return { ok: false, executable, reason: 'not found' };
  }

  const versionResult = run(
    executable,
    ['-c', 'import sys; print("%d.%d.%d" % sys.version_info[:3]); raise SystemExit(sys.version_info < (3, 11))'],
    env,
  );
  if (versionResult.error) {
    return { ok: false, executable, reason: versionResult.error.message };
  }

  const version = (versionResult.stdout || '').trim() || 'unknown';
  if (versionResult.status !== 0) {
    if (version === 'unknown') {
      const detail = (versionResult.stderr || '').trim() || `exit ${versionResult.status}`;
      return { ok: false, executable, version, reason: `could not read Python version (${detail})` };
    }
    return { ok: false, executable, version, reason: `Python ${version} is older than 3.11` };
  }

  const pipResult = run(executable, ['-m', 'pip', '--version'], env);
  if (pipResult.status !== 0) {
    return { ok: false, executable, version, reason: `Python ${version} has no usable pip` };
  }

  return { ok: true, executable, version };
}

function resolveOverride(value, pathValue) {
  if (path.isAbsolute(value) || value.includes(path.sep) || value.includes('/')) {
    return value;
  }
  return findOnPath(value, pathValue) || value;
}

function findUvPython(env) {
  const uv = findOnPath('uv', env.PATH);
  if (!uv) return null;
  const result = run(uv, ['python', 'find', '>=3.11'], env);
  if (result.status !== 0) return null;
  const found = (result.stdout || '').trim();
  return found || null;
}

function formatFailure(inspected, override) {
  const lines = [
    'DMG packaging requires Python 3.11 or newer with pip.',
  ];
  if (override) {
    lines.push(`OPENBITFUN_DMG_PYTHON=${override} is not usable.`);
  }
  if (inspected.length > 0) {
    lines.push('Inspected:');
    for (const item of inspected) {
      lines.push(`  ${item.executable}: ${item.reason}`);
    }
  } else {
    lines.push('No Python interpreter was found on PATH or in common install locations.');
  }
  lines.push('Install Python 3.11+ with pip, or set OPENBITFUN_DMG_PYTHON to its executable.');
  return lines.join('\n');
}

export function resolveDmgPython({
  env = process.env,
  wellKnown,
  homedir: home = homedir(),
} = {}) {
  const pathValue = env.PATH || '';
  const inspected = [];
  const consider = (executable) => {
    const result = inspectPython(executable, env);
    inspected.push(result);
    return result.ok ? result.executable : null;
  };

  if (env.OPENBITFUN_DMG_PYTHON) {
    const override = resolveOverride(env.OPENBITFUN_DMG_PYTHON, pathValue);
    const resolved = consider(override);
    if (resolved) return resolved;
    throw new Error(formatFailure(inspected, env.OPENBITFUN_DMG_PYTHON));
  }

  const discovered = unique([
    ...pathCandidates(pathValue),
    ...(wellKnown ?? defaultWellKnownPythons(home, env)),
  ]);
  for (const candidate of discovered) {
    const resolved = consider(candidate);
    if (resolved) return resolved;
  }

  const uvPython = findUvPython(env);
  if (uvPython) {
    const resolved = consider(uvPython);
    if (resolved) return resolved;
  }

  throw new Error(formatFailure(inspected));
}

function isCli() {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isCli()) {
  try {
    process.stdout.write(`${resolveDmgPython()}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

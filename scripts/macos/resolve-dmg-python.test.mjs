import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveDmgPython } from './resolve-dmg-python.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));

function writeStub(dir, name, { version, pip = true }) {
  const path = join(dir, name);
  const [major, minor] = version.split('.').map(Number);
  writeFileSync(path, `#!/bin/bash
set -euo pipefail
if [[ "\${1:-}" == "--version" ]]; then
  echo "Python ${version}"
  exit 0
fi
  if [[ "\${1:-}" == "-c" ]]; then
  code="\${2:-}"
  if [[ "\$code" == *"version_info[:3]"* ]]; then
    echo "${version}.0"
  fi
  if [[ "\$code" == *"version_info < (3, 11)"* || "\$code" == *"version_info >= (3, 11)"* ]]; then
    if (( ${major} > 3 || (${major} == 3 && ${minor} >= 11) )); then
      exit 0
    fi
    exit 1
  fi
  exit 0
fi
if [[ "\${1:-}" == "-m" && "\${2:-}" == "pip" ]]; then
  if [[ "${pip ? '1' : '0'}" != "1" ]]; then
    echo "No module named pip" >&2
    exit 1
  fi
  echo "pip 24.0 from stub (python ${version})"
  exit 0
fi
echo "unexpected stub invocation: $*" >&2
exit 2
`);
  chmodSync(path, 0o755);
  return path;
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'openbitfun-dmg-python-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('keeps python3 when it already meets the DMG tooling requirement', () => {
  withTempDir((dir) => {
    const python3 = writeStub(dir, 'python3', { version: '3.12' });
    writeStub(dir, 'python3.13', { version: '3.13' });
    const resolved = resolveDmgPython({
      env: { PATH: dir },
      wellKnown: [],
      homedir: dir,
    });
    assert.equal(resolved, python3);
  });
});

test('skips a PATH python3 older than 3.11 and uses a versioned interpreter', () => {
  withTempDir((dir) => {
    writeStub(dir, 'python3', { version: '3.10' });
    const python312 = writeStub(dir, 'python3.12', { version: '3.12' });
    const resolved = resolveDmgPython({
      env: { PATH: dir },
      wellKnown: [],
      homedir: dir,
    });
    assert.equal(resolved, python312);
  });
});

test('finds a compatible interpreter in well-known install locations', () => {
  withTempDir((dir) => {
    const pathDir = join(dir, 'path');
    const brewDir = join(dir, 'homebrew');
    mkdirSync(pathDir);
    mkdirSync(brewDir);
    writeStub(pathDir, 'python3', { version: '3.10' });
    const brewPython = writeStub(brewDir, 'python3.12', { version: '3.12' });
    const resolved = resolveDmgPython({
      env: { PATH: pathDir },
      wellKnown: [brewPython],
      homedir: dir,
    });
    assert.equal(resolved, brewPython);
  });
});

test('honors OPENBITFUN_DMG_PYTHON when that interpreter is usable', () => {
  withTempDir((dir) => {
    writeStub(dir, 'python3', { version: '3.12' });
    const override = writeStub(dir, 'custom-python', { version: '3.13' });
    const resolved = resolveDmgPython({
      env: { PATH: dir, OPENBITFUN_DMG_PYTHON: override },
      wellKnown: [],
      homedir: dir,
    });
    assert.equal(resolved, override);
  });
});

test('rejects OPENBITFUN_DMG_PYTHON when that interpreter is too old', () => {
  withTempDir((dir) => {
    writeStub(dir, 'python3.12', { version: '3.12' });
    const override = writeStub(dir, 'python3', { version: '3.10' });
    assert.throws(
      () => resolveDmgPython({
        env: { PATH: dir, OPENBITFUN_DMG_PYTHON: override },
        wellKnown: [],
        homedir: dir,
      }),
      /OPENBITFUN_DMG_PYTHON/,
    );
  });
});

test('rejects an interpreter that cannot run pip', () => {
  withTempDir((dir) => {
    writeStub(dir, 'python3', { version: '3.12', pip: false });
    assert.throws(
      () => resolveDmgPython({
        env: { PATH: dir },
        wellKnown: [],
        homedir: dir,
      }),
      /pip/,
    );
  });
});

test('uses uv python find when PATH and well-known locations have no match', () => {
  withTempDir((dir) => {
    writeStub(dir, 'python3', { version: '3.10' });
    const uvPython = writeStub(dir, 'uv-python', { version: '3.12' });
    const uv = join(dir, 'uv');
    writeFileSync(uv, `#!/bin/bash
set -euo pipefail
if [[ "\${1:-}" == "python" && "\${2:-}" == "find" ]]; then
  echo "${uvPython}"
  exit 0
fi
exit 2
`);
    chmodSync(uv, 0o755);
    const resolved = resolveDmgPython({
      env: { PATH: dir },
      wellKnown: [],
      homedir: dir,
    });
    assert.equal(resolved, uvPython);
  });
});

test('fails with a diagnostic when no usable Python 3.11 interpreter exists', () => {
  withTempDir((dir) => {
    writeStub(dir, 'python3', { version: '3.10' });
    assert.throws(
      () => resolveDmgPython({
        env: { PATH: dir },
        wellKnown: [],
        homedir: dir,
      }),
      /Python 3\.11/,
    );
  });
});

test('create-dmg.sh resolves Python through the shared helper', () => {
  const source = readFileSync(join(scriptDir, 'create-dmg.sh'), 'utf8');
  assert.match(source, /resolve-dmg-python\.mjs/);
  assert.doesNotMatch(source, /OPENBITFUN_DMG_PYTHON:-python3/);
});

test('the resolver CLI prints a usable interpreter on this host', { skip: process.platform !== 'darwin' }, () => {
  const result = spawnSync(process.execPath, [join(scriptDir, 'resolve-dmg-python.mjs')], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const python = result.stdout.trim();
  assert.ok(python, 'resolver printed no interpreter');
  const version = spawnSync(python, ['-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(version.status, 0, version.stderr);
  const [major, minor] = version.stdout.trim().split('.').map(Number);
  assert.ok(major > 3 || (major === 3 && minor >= 11), `resolved ${python} (${version.stdout.trim()})`);
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildTargetCachePaths,
  cleanWorkspaceArtifacts,
  computeRustCacheKeys,
  extractReleaseProfiles,
  extractThirdPartyLockEntries,
  pruneSupersededCaches,
} from './rust-release-cache.mjs';

test('extractThirdPartyLockEntries ignores workspace version bumps while tracking third-party crates', () => {
  const lockA = `
version = 4

[[package]]
name = "openbitfun-desktop"
version = "2.0.0-beta.1"
dependencies = ["serde"]

[[package]]
name = "serde"
version = "1.0.219"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "aaa111"
`;
  const lockB = lockA.replace('2.0.0-beta.1', '2.0.0-beta.2');
  const lockC = lockA.replace('1.0.219', '1.0.220');

  assert.deepEqual(extractThirdPartyLockEntries(lockA), extractThirdPartyLockEntries(lockB));
  assert.notDeepEqual(extractThirdPartyLockEntries(lockA), extractThirdPartyLockEntries(lockC));
});

test('extractReleaseProfiles captures release profile changes and ignores workspace version changes', () => {
  const tomlA = `
[workspace.package]
version = "2.0.0-beta.1"

[profile.dev]
debug = "line-tables-only"

[profile.release]
opt-level = "s"
lto = "thin"
strip = true
`;
  const tomlB = tomlA.replace('2.0.0-beta.1', '2.0.0-beta.2');
  const tomlC = tomlA.replace('opt-level = "s"', 'opt-level = 3');

  assert.equal(extractReleaseProfiles(tomlA), extractReleaseProfiles(tomlB));
  assert.notEqual(extractReleaseProfiles(tomlA), extractReleaseProfiles(tomlC));
});

test('computeRustCacheKeys stays stable across beta/nightly version projection and includes target + runner paths', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'obf-rust-cache-key-'));
  try {
    mkdirSync(path.join(dir, 'src/apps/desktop-nsh/native'), { recursive: true });
    writeFileSync(
      path.join(dir, 'Cargo.toml'),
      '[workspace.package]\nversion = "2.0.0"\n[profile.release]\nopt-level = "s"\nlto = "thin"\n',
    );
    writeFileSync(
      path.join(dir, 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "openbitfun-core"\nversion = "2.0.0"\n\n[[package]]\nname = "tokio"\nversion = "1.52.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "123"\n',
    );
    writeFileSync(
      path.join(dir, 'src/apps/desktop-nsh/native/Cargo.toml'),
      '[profile.release]\nopt-level = "s"\nlto = "thin"\n',
    );
    writeFileSync(
      path.join(dir, 'src/apps/desktop-nsh/native/Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "nsh-core"\nversion = "0.9.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "456"\n',
    );

    const before = computeRustCacheKeys({
      rootDir: dir,
      scope: 'desktop',
      platform: 'linux-x64',
      target: 'x86_64-unknown-linux-gnu',
      includeRunner: true,
      os: 'linux',
      rustcVersion: 'rustc 1.97.0 (abc 2026-01-01)',
    });

    // Simulate set-build-version.mjs rewriting workspace versions.
    writeFileSync(
      path.join(dir, 'Cargo.toml'),
      '[workspace.package]\nversion = "2.0.0-beta.2"\n[profile.release]\nopt-level = "s"\nlto = "thin"\n',
    );
    writeFileSync(
      path.join(dir, 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "openbitfun-core"\nversion = "2.0.0-beta.2"\n\n[[package]]\nname = "tokio"\nversion = "1.52.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "123"\n',
    );

    const after = computeRustCacheKeys({
      rootDir: dir,
      scope: 'desktop',
      platform: 'linux-x64',
      target: 'x86_64-unknown-linux-gnu',
      includeRunner: true,
      os: 'linux',
      rustcVersion: 'rustc 1.97.0 (abc 2026-01-01)',
    });

    assert.equal(before.targetKey, after.targetKey);
    assert.equal(before.runnerKey, after.runnerKey);
    assert.equal(before.registryKey, after.registryKey);
    assert.match(before.targetKey, /^rust-desktop-v2-linux-x64-/);
    assert.match(before.runnerKey, /^rust-runner-v2-linux-x64-/);

    // Changing a root third-party crate must NOT bust the independent runner cache.
    writeFileSync(
      path.join(dir, 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "openbitfun-core"\nversion = "2.0.0-beta.2"\n\n[[package]]\nname = "tokio"\nversion = "1.53.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "999"\n',
    );
    const afterRootDep = computeRustCacheKeys({
      rootDir: dir,
      scope: 'desktop',
      platform: 'linux-x64',
      target: 'x86_64-unknown-linux-gnu',
      includeRunner: true,
      os: 'linux',
      rustcVersion: 'rustc 1.97.0 (abc 2026-01-01)',
    });
    assert.notEqual(before.targetKey, afterRootDep.targetKey);
    assert.equal(before.runnerKey, afterRootDep.runnerKey);

    // Changing a runner third-party crate must NOT bust the root workspace cache.
    writeFileSync(
      path.join(dir, 'src/apps/desktop-nsh/native/Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "nsh-core"\nversion = "0.8.2"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "789"\n',
    );
    const afterRunnerDep = computeRustCacheKeys({
      rootDir: dir,
      scope: 'desktop',
      platform: 'linux-x64',
      target: 'x86_64-unknown-linux-gnu',
      includeRunner: true,
      os: 'linux',
      rustcVersion: 'rustc 1.97.0 (abc 2026-01-01)',
    });
    assert.equal(afterRootDep.targetKey, afterRunnerDep.targetKey);
    assert.notEqual(afterRootDep.runnerKey, afterRunnerDep.runnerKey);

    assert.deepEqual(before.targetPaths, [
      'target/release/deps',
      'target/release/build',
      'target/release/.fingerprint',
      'target/x86_64-unknown-linux-gnu/release/deps',
      'target/x86_64-unknown-linux-gnu/release/build',
      'target/x86_64-unknown-linux-gnu/release/.fingerprint',
    ]);
    assert.deepEqual(before.runnerPaths, [
      'target/desktop-nsh-runner/release/deps',
      'target/desktop-nsh-runner/release/build',
      'target/desktop-nsh-runner/release/.fingerprint',
      'target/desktop-nsh-runner/x86_64-unknown-linux-gnu/release/deps',
      'target/desktop-nsh-runner/x86_64-unknown-linux-gnu/release/build',
      'target/desktop-nsh-runner/x86_64-unknown-linux-gnu/release/.fingerprint',
    ]);
    assert.deepEqual(
      buildTargetCachePaths({ target: 'x86_64-unknown-linux-gnu', includeRunner: true }),
      [...before.targetPaths, ...before.runnerPaths],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanWorkspaceArtifacts removes workspace crates in both legacy and Cargo 1.100 v2 layouts', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'obf-rust-cache-clean-'));
  try {
    const deps = path.join(dir, 'target/x86_64-unknown-linux-gnu/release/deps');
    const fp = path.join(dir, 'target/x86_64-unknown-linux-gnu/release/.fingerprint');
    const build = path.join(dir, 'target/x86_64-unknown-linux-gnu/release/build');
    mkdirSync(deps, { recursive: true });
    mkdirSync(path.join(fp, 'openbitfun-core-0123456789abcdef'), { recursive: true });
    mkdirSync(path.join(fp, 'tokio-fedcba9876543210'), { recursive: true });
    // Cargo 1.100 v2 build-unit layout: build/<pkg-name>/<unit-id>/...
    mkdirSync(path.join(build, 'openbitfun-desktop', 'abc123def456'), { recursive: true });
    mkdirSync(path.join(build, 'relay-admin', 'abc123def456'), { recursive: true });
    mkdirSync(path.join(build, 'tokio', 'fedcba987654'), { recursive: true });

    writeFileSync(path.join(deps, 'libopenbitfun_core-0123456789abcdef.rlib'), 'workspace');
    writeFileSync(path.join(deps, 'libopenbitfun_desktop_lib-0123456789abcdef.so'), 'cdylib');
    writeFileSync(path.join(deps, 'openbitfun_desktop.pdb'), 'pdb');
    writeFileSync(path.join(deps, 'libtokio-fedcba9876543210.rlib'), 'thirdparty');
    writeFileSync(path.join(deps, 'libserde_derive-fedcba9876543210.so'), 'procmacro');
    writeFileSync(path.join(build, 'openbitfun-desktop', 'abc123def456', 'libopenbitfun_desktop_lib.so'), 'cdylib-v2');
    writeFileSync(path.join(build, 'relay-admin', 'abc123def456', 'relay-admin'), 'bin-v2');
    writeFileSync(path.join(build, 'tokio', 'fedcba987654', 'libtokio.rlib'), 'thirdparty-v2');
    writeFileSync(path.join(build, 'tokio', 'fedcba987654', 'tokio.pdb'), 'pdb-v2');

    const result = cleanWorkspaceArtifacts({
      rootDir: dir,
      target: 'x86_64-unknown-linux-gnu',
      crateNames: new Set(['openbitfun_core', 'openbitfun_desktop', 'openbitfun_desktop_lib', 'relay_admin']),
    });

    assert.equal(result.removedEntries, 7);
    assert.equal(existsSync(path.join(deps, 'libopenbitfun_core-0123456789abcdef.rlib')), false);
    assert.equal(existsSync(path.join(deps, 'openbitfun_desktop.pdb')), false);
    assert.equal(existsSync(path.join(fp, 'openbitfun-core-0123456789abcdef')), false);
    assert.equal(existsSync(path.join(build, 'openbitfun-desktop')), false);
    assert.equal(existsSync(path.join(build, 'relay-admin')), false);
    assert.equal(existsSync(path.join(build, 'tokio', 'fedcba987654', 'tokio.pdb')), false);
    assert.equal(existsSync(path.join(build, 'tokio', 'fedcba987654', 'libtokio.rlib')), true);
    assert.equal(existsSync(path.join(deps, 'libtokio-fedcba9876543210.rlib')), true);
    assert.equal(existsSync(path.join(deps, 'libserde_derive-fedcba9876543210.so')), true);
    assert.equal(existsSync(path.join(fp, 'tokio-fedcba9876543210')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneSupersededCaches deletes only stale entries on the same ref', async () => {
  const deletedUrls = [];
  const fakeFetch = async (url, opts) => {
    if (!opts?.method || opts.method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          actions_caches: [
            { id: 1, key: 'rust-desktop-v1-macos-arm64-env1-old', ref: 'refs/heads/main' },
            { id: 2, key: 'rust-desktop-v1-macos-arm64-env1-new', ref: 'refs/heads/main' },
            { id: 3, key: 'rust-desktop-v1-macos-arm64-env1-old', ref: 'refs/heads/beta' },
            { id: 4, key: 'rust-desktop-v1-linux-x64-env1-old', ref: 'refs/heads/main' },
          ],
        }),
      };
    }
    deletedUrls.push(url);
    return { ok: true, status: 204 };
  };

  const result = await pruneSupersededCaches({
    token: 'tok',
    repository: 'openBitFun/OpenBitFun',
    ref: 'refs/heads/main',
    prefix: 'rust-desktop-v1-macos-arm64-env1-',
    keep: 'rust-desktop-v1-macos-arm64-env1-new',
    fetchImpl: fakeFetch,
  });

  assert.equal(result.deleted, 1);
  assert.deepEqual(deletedUrls, ['https://api.github.com/repos/openBitFun/OpenBitFun/actions/caches/1']);
});

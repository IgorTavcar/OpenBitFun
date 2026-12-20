import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { buildWithCargoInventory, isManagedBuildDirCargo, readCargoInventory } from './cargo-build-inventory.mjs';
import {
  collectGcPlan,
  extractDepsArtifactHash,
  isCompilerBusy,
  isTargetProfileBusy,
  parseGcArgs,
  profileFromTauriBuildArgs,
  runCargoTargetGc,
  selectStaleByMtime,
  splitFingerprintDir,
  splitIncrementalCrateDir,
  targetFromTauriBuildArgs,
} from './cargo-target-gc.mjs';

function fixtureRoot() {
  const root = join(tmpdir(), `openbitfun-target-gc-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  return {
    root,
    cleanup: () => rmSync(root, { force: true, recursive: true }),
  };
}

function writeInventory(profileDir, hashes = ['bbbbbbbbbbbbbbbb']) {
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, '.openbitfun-cargo-inventory-v1.json'), JSON.stringify({
    rootPackage: 'desktop', hashes, crates: ['desktop'],
  }));
}

function touchDir(path, mtimeMs) {
  mkdirSync(path, { recursive: true });
  const date = new Date(mtimeMs);
  utimesSync(path, date, date);
}

function touchFile(path, mtimeMs) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x');
  const date = new Date(mtimeMs);
  utimesSync(path, date, date);
}

function touchFingerprint(
  profileDir,
  dirName,
  unitName,
  metadata,
  mtimeMs,
  invokedMtimeMs = mtimeMs
) {
  const fingerprintDir = join(profileDir, '.fingerprint', dirName);
  mkdirSync(fingerprintDir, { recursive: true });
  const unitPath = join(fingerprintDir, `${unitName}.json`);
  writeFileSync(unitPath, JSON.stringify(metadata));
  const invokedPath = join(fingerprintDir, 'invoked.timestamp');
  writeFileSync(invokedPath, '');
  const date = new Date(mtimeMs);
  utimesSync(unitPath, date, date);
  const invokedDate = new Date(invokedMtimeMs);
  utimesSync(invokedPath, invokedDate, invokedDate);
  utimesSync(fingerprintDir, date, date);
}

test('split helpers parse cargo cache names', () => {
  assert.deepEqual(splitIncrementalCrateDir('openbitfun_core-3vwcc7dt79hqo'), {
    crate: 'openbitfun_core',
    hash: '3vwcc7dt79hqo',
  });
  assert.deepEqual(splitFingerprintDir('aes-gcm-150676ea617fdfd1'), {
    stem: 'aes-gcm',
    hash: '150676ea617fdfd1',
  });
  assert.equal(extractDepsArtifactHash('libsyn-0ddb3bc374064a9b.rlib'), '0ddb3bc374064a9b');
  assert.equal(
    extractDepsArtifactHash('openbitfun_core-023db5b6b08d0150.02dradpmwvb53dgn1eck0186y.rcgu.o'),
    '023db5b6b08d0150'
  );
});

test('selectStaleByMtime keeps newest entries', () => {
  const stale = selectStaleByMtime(
    [
      { path: 'a', mtimeMs: 1 },
      { path: 'b', mtimeMs: 3 },
      { path: 'c', mtimeMs: 2 },
    ],
    1
  );
  assert.deepEqual(new Set(stale), new Set(['a', 'c']));
});

test('collectGcPlan keeps distinct Cargo units while pruning stale generations', () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const profileDir = join(root, 'debug');
    writeInventory(profileDir, ['bbbbbbbbbbbbbbbb', 'ffffffffffffffff']);
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1_000;

    touchDir(join(profileDir, 'incremental', 'openbitfun_core-oldhash1'), now - 3_000);
    touchDir(join(profileDir, 'incremental', 'openbitfun_core-newhash2'), now);
    touchDir(
      join(profileDir, 'incremental', 'openbitfun_core-newhash2', 's-old-session'),
      now - 2_000
    );
    touchDir(
      join(profileDir, 'incremental', 'openbitfun_core-newhash2', 's-new-session'),
      now
    );

    const libUnit = { target: 1, profile: 2, path: 3, compile_kind: 0 };
    touchFingerprint(
      profileDir,
      'openbitfun-core-aaaaaaaaaaaaaaaa',
      'lib-openbitfun_core',
      { ...libUnit, features: '["old"]' },
      now - 3 * dayMs
    );
    touchFingerprint(
      profileDir,
      'openbitfun-core-bbbbbbbbbbbbbbbb',
      'lib-openbitfun_core',
      { ...libUnit, features: '["latest"]' },
      now
    );
    // Same group and features, different dependency graph, still in use.
    touchFingerprint(profileDir, 'openbitfun-core-ffffffffffffffff', 'lib-openbitfun_core',
      { ...libUnit, features: '["latest"]', deps: [[1, 'regex_automata', false, 2]] }, now - 4 * dayMs);
    touchFile(join(profileDir, 'deps', 'libopenbitfun_core-ffffffffffffffff.rlib'), now - 4 * dayMs);
    // A recent compile stamp extends the grace period for an inactive variant.
    touchFingerprint(
      profileDir,
      'openbitfun-core-cccccccccccccccc',
      'lib-openbitfun_core',
      { ...libUnit, features: '["recent"]' },
      now - 3 * dayMs,
      now - 60 * 60 * 1_000
    );
    // Test units are a distinct Cargo unit and remain independently reusable.
    touchFingerprint(
      profileDir,
      'openbitfun-core-dddddddddddddddd',
      'test-lib-openbitfun_core',
      { target: 1, profile: 4, path: 3, compile_kind: 0 },
      now - 4 * dayMs
    );
    // An old incomplete fingerprint is abandoned output.
    touchDir(
      join(profileDir, '.fingerprint', 'openbitfun-core-eeeeeeeeeeeeeeee'),
      now - 5 * dayMs
    );

    touchFile(join(profileDir, 'deps', 'libopenbitfun_core-aaaaaaaaaaaaaaaa.rlib'), now - 2 * dayMs);
    touchFile(join(profileDir, 'deps', 'libopenbitfun_core-bbbbbbbbbbbbbbbb.rlib'), now);
    touchFile(join(profileDir, 'deps', 'libopenbitfun_core-cccccccccccccccc.rlib'), now);
    touchFile(join(profileDir, 'deps', 'libopenbitfun_core-dddddddddddddddd.rlib'), now);
    touchFile(join(profileDir, 'deps', 'libopenbitfun_core-eeeeeeeeeeeeeeee.rlib'), now - 2 * dayMs);

    touchDir(join(profileDir, 'build', 'openbitfun-core-aaaaaaaaaaaaaaaa'), now - 2 * dayMs);
    touchDir(join(profileDir, 'build', 'openbitfun-core-bbbbbbbbbbbbbbbb'), now);
    touchDir(join(profileDir, 'build', 'openbitfun-core-eeeeeeeeeeeeeeee'), now - 2 * dayMs);

    const plan = collectGcPlan(profileDir, { now, fingerprintMinAgeMs: dayMs });

    assert.ok(!plan.all.some(path => path.includes('ffffffffffffffff')));
    assert.ok(plan.incremental.some((path) => path.endsWith('openbitfun_core-oldhash1')));
    assert.ok(
      plan.incremental.some((path) =>
        path.includes(`${join('openbitfun_core-newhash2', 's-old-session')}`)
      )
    );
    assert.ok(plan.fingerprint.some((path) => path.endsWith('openbitfun-core-aaaaaaaaaaaaaaaa')));
    assert.ok(plan.fingerprint.some((path) => path.endsWith('openbitfun-core-eeeeeeeeeeeeeeee')));
    assert.ok(!plan.fingerprint.some((path) => path.endsWith('openbitfun-core-bbbbbbbbbbbbbbbb')));
    assert.ok(!plan.fingerprint.some((path) => path.endsWith('openbitfun-core-cccccccccccccccc')));
    assert.ok(!plan.fingerprint.some((path) => path.endsWith('openbitfun-core-dddddddddddddddd')));
    assert.ok(plan.deps.some((path) => path.endsWith('libopenbitfun_core-aaaaaaaaaaaaaaaa.rlib')));
    assert.ok(plan.deps.some((path) => path.endsWith('libopenbitfun_core-eeeeeeeeeeeeeeee.rlib')));
    assert.ok(!plan.deps.some((path) => path.endsWith('libopenbitfun_core-bbbbbbbbbbbbbbbb.rlib')));
    assert.ok(!plan.deps.some((path) => path.endsWith('libopenbitfun_core-cccccccccccccccc.rlib')));
    assert.ok(!plan.deps.some((path) => path.endsWith('libopenbitfun_core-dddddddddddddddd.rlib')));
    assert.ok(plan.build.some((path) => path.endsWith('openbitfun-core-aaaaaaaaaaaaaaaa')));
    assert.ok(plan.build.some((path) => path.endsWith('openbitfun-core-eeeeeeeeeeeeeeee')));
    assert.ok(!plan.build.some((path) => path.endsWith('openbitfun-core-bbbbbbbbbbbbbbbb')));
  } finally {
    cleanup();
  }
});

test('runCargoTargetGc prunes old generations and honors dry-run', () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const targetDir = join(root, 'target');
    const profileDir = join(targetDir, 'debug');
    writeInventory(profileDir);
    const now = Date.now();
    touchDir(join(profileDir, 'incremental', 'openbitfun_demo-old'), now - 1_000);
    touchDir(join(profileDir, 'incremental', 'openbitfun_demo-new'), now);
    const unit = { target: 1, profile: 2, path: 3, compile_kind: 0 };
    touchFingerprint(
      profileDir,
      'openbitfun-demo-aaaaaaaaaaaaaaaa',
      'lib-openbitfun_demo',
      unit,
      now - 1_000
    );
    touchFingerprint(
      profileDir,
      'openbitfun-demo-bbbbbbbbbbbbbbbb',
      'lib-openbitfun_demo',
      unit,
      now
    );
    touchFile(join(profileDir, 'deps', 'libopenbitfun_demo-aaaaaaaaaaaaaaaa.rlib'), now - 1_000);
    touchFile(join(profileDir, 'deps', 'libopenbitfun_demo-bbbbbbbbbbbbbbbb.rlib'), now);
    touchFile(join(profileDir, 'deps', 'libghost-cccccccccccccccc.rlib'), now - 2_000);

    const dry = runCargoTargetGc({
      rootDir: root,
      targetDir,
      profile: 'debug',
      dryRun: true,
      fingerprintMinAgeHours: 0,
      skipIfBusy: false,
      logger: { info() {}, warn() {} },
    });
    assert.equal(dry.dryRun, true);
    assert.ok(dry.counts.total >= 2);
    assert.ok(existsSync(join(profileDir, 'incremental', 'openbitfun_demo-old')));

    const live = runCargoTargetGc({
      rootDir: root,
      targetDir,
      profile: 'debug',
      dryRun: false,
      fingerprintMinAgeHours: 0,
      skipIfBusy: false,
      logger: { info() {}, warn() {} },
    });
    assert.equal(live.skipped, false);
    assert.equal(existsSync(join(profileDir, 'incremental', 'openbitfun_demo-old')), false);
    assert.equal(existsSync(join(profileDir, 'incremental', 'openbitfun_demo-new')), true);
    assert.equal(
      existsSync(join(profileDir, '.fingerprint', 'openbitfun-demo-aaaaaaaaaaaaaaaa')),
      false
    );
    assert.equal(
      existsSync(join(profileDir, 'deps', 'libopenbitfun_demo-aaaaaaaaaaaaaaaa.rlib')),
      false
    );
    assert.equal(
      existsSync(join(profileDir, 'deps', 'libopenbitfun_demo-bbbbbbbbbbbbbbbb.rlib')),
      true
    );
    assert.equal(existsSync(join(profileDir, 'deps', 'libghost-cccccccccccccccc.rlib')), false);
  } finally {
    cleanup();
  }
});

test('missing or malformed build inventory skips deletion', () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const profileDir = join(root, 'debug');
    const orphan = join(profileDir, 'deps', 'libghost-cccccccccccccccc.rlib');
    touchFile(orphan, 1);
    for (const content of [undefined, '{', 'null', '{"hashes":[]}']) {
      if (content !== undefined) writeFileSync(join(profileDir, '.openbitfun-cargo-inventory-v1.json'), content);
      const result = runCargoTargetGc({ targetDir: root, skipIfBusy: false });
      assert.equal(result.reason, 'missing-inventory');
      assert.ok(existsSync(orphan));
    }
  } finally {
    cleanup();
  }
});

test('a fresh Cargo build protects live variants and build scripts while expired artifacts are collected', async (t) => {
  if (isManagedBuildDirCargo()) {
    t.skip('Active cargo manages shared build-dir outside ./target');
    return;
  }
  const { root, cleanup } = fixtureRoot();
  try {
    const profileDir = join(root, 'target', 'debug');
    const env = { ...process.env, CARGO_TARGET_DIR: join(root, 'target') };
    const options = { cwd: root, profileDir, env, rootPackage: 'consumer' };
    for (const dir of ['src', 'dual/src']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'Cargo.toml'), `[package]
name = "consumer"
version = "0.1.0"
edition = "2021"
[dependencies.dual]
path = "dual"
features = ["runtime"]
[build-dependencies.dual]
path = "dual"
features = ["builder"]
[features]
extra = ["dual/extra"]
`);
    writeFileSync(join(root, 'dual/Cargo.toml'), `[package]
name = "dual"
version = "0.1.0"
edition = "2021"
[features]
builder = []
runtime = []
extra = []
`);
    writeFileSync(join(root, 'build.rs'), 'fn main() { dual::run() }');
    writeFileSync(join(root, 'src/lib.rs'), 'pub use dual::run;');
    writeFileSync(join(root, 'dual/src/lib.rs'), 'pub fn run() {}');
    const build = ['build', '--offline'];
    await buildWithCargoInventory([...build, '--features', 'extra'], options);
    const previous = readCargoInventory(profileDir);
    await buildWithCargoInventory(build, options);
    const inventoryBeforeFreshBuild = readCargoInventory(profileDir);
    await buildWithCargoInventory(build, options); // Every compiler-artifact is now fresh.
    const current = readCargoInventory(profileDir);
    assert.notEqual(current.source, inventoryBeforeFreshBuild.source);
    const retired = [...previous.hashes].filter(hash => !current.hashes.has(hash));
    assert.ok(retired.length > 0);
    const gc = runCargoTargetGc({ targetDir: env.CARGO_TARGET_DIR, fingerprintMinAgeHours: 0 });
    assert.equal(gc.skipped, false);
    assert.ok(retired.some(hash => gc.removed.some(path => path.endsWith(`dual-${hash}`))));
    assert.ok(gc.removed.every(path => ![...current.hashes].some(hash => path.includes(hash))));
    const next = spawnSync('cargo', [...build, '--message-format=json'], {
      cwd: root, env, windowsHide: true, encoding: 'utf8',
    });
    assert.equal(next.status, 0, next.stderr);
    const artifacts = next.stdout.trim().split('\n').map(line => JSON.parse(line))
      .filter(message => message.reason === 'compiler-artifact');
    assert.ok(artifacts.length >= 4);
    assert.ok(artifacts.every(message => message.fresh));

    const manifest = join(profileDir, '.openbitfun-cargo-inventory-v1.json');
    const successful = readFileSync(manifest, 'utf8');
    await assert.rejects(buildWithCargoInventory([...build, '--features', 'missing'], options));
    assert.equal(readFileSync(manifest, 'utf8'), successful);
  } finally {
    cleanup();
  }
});

test('Windows compiler detection passes each tasklist filter as one argument', () => {
  const calls = [];
  const busy = isCompilerBusy({
    platform: 'win32',
    exec(command, args) {
      calls.push({ command, args });
      return args.includes('IMAGENAME eq rustc.exe') ? 'rustc.exe 123 Console 1 10,000 K\n' : '';
    },
  });

  assert.equal(busy, true);
  assert.deepEqual(calls, [
    {
      command: 'tasklist',
      args: ['/FI', 'IMAGENAME eq cargo.exe', '/NH'],
    },
    {
      command: 'tasklist',
      args: ['/FI', 'IMAGENAME eq rustc.exe', '/NH'],
    },
  ]);
});

test('target busy detection scopes Cargo locks to the selected profile', () => {
  const { root, cleanup } = fixtureRoot();
  try {
    const profileDir = join(root, 'target', 'debug');
    touchFile(join(profileDir, '.cargo-lock'), Date.now());

    assert.equal(
      isTargetProfileBusy({
        profileDir,
        platform: 'darwin',
        exec(command) {
          assert.equal(command, 'lsof');
          return '123\n';
        },
      }),
      true
    );

    assert.equal(
      isTargetProfileBusy({
        profileDir,
        platform: 'darwin',
        exec(command) {
          assert.equal(command, 'lsof');
          const error = new Error('no open files');
          error.status = 1;
          throw error;
        },
      }),
      false
    );
  } finally {
    cleanup();
  }
});

test('dry-run environment remains effective when CLI omits the flag', () => {
  const { root, cleanup } = fixtureRoot();
  const previous = process.env.OPENBITFUN_TARGET_GC_DRY_RUN;
  try {
    const targetDir = join(root, 'target');
    const profileDir = join(targetDir, 'debug');
    writeInventory(profileDir);
    touchDir(join(profileDir, 'incremental', 'openbitfun_demo-old'), 1);
    touchDir(join(profileDir, 'incremental', 'openbitfun_demo-new'), 2);
    process.env.OPENBITFUN_TARGET_GC_DRY_RUN = '1';

    const result = runCargoTargetGc({
      rootDir: root,
      targetDir,
      profile: 'debug',
      skipIfBusy: false,
      logger: { info() {}, warn() {} },
    });

    assert.equal(parseGcArgs([]).dryRun, undefined);
    assert.equal(result.dryRun, true);
    assert.equal(existsSync(join(profileDir, 'incremental', 'openbitfun_demo-old')), true);
  } finally {
    if (previous === undefined) {
      delete process.env.OPENBITFUN_TARGET_GC_DRY_RUN;
    } else {
      process.env.OPENBITFUN_TARGET_GC_DRY_RUN = previous;
    }
    cleanup();
  }
});

test('tauri build argv helpers resolve profile and target', () => {
  assert.equal(profileFromTauriBuildArgs(['--debug']), 'debug');
  assert.equal(profileFromTauriBuildArgs(['--profile', 'release-fast']), 'release-fast');
  assert.equal(profileFromTauriBuildArgs([]), 'release');
  assert.equal(targetFromTauriBuildArgs(['--target', 'aarch64-apple-darwin']), 'aarch64-apple-darwin');
  assert.equal(targetFromTauriBuildArgs([]), null);
});

test('macOS desktop GC retains archive and Mach-O debug generations and removes expired loose objects', {
  skip: process.platform !== 'darwin',
}, () => {
  const { root, cleanup } = fixtureRoot();
  const profile = 'desktop-dev';
  const profileDir = join(root, profile);
  const deps = join(profileDir, 'deps');
  const examples = join(profileDir, 'examples');
  const old = new Date(Date.now() - 48 * 3600_000);
  function run(cmd, args) {
    const result = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  }
  const obj = name => join(deps, `sample.${name}.rcgu.o`);
  try {
    mkdirSync(deps, { recursive: true });
    mkdirSync(examples);
    writeInventory(profileDir);
    writeFileSync(join(root, 'sample.c'), 'int main(void) { return 0; }');
    // The previous executable still needs its loose object for source lines.
    const linked = obj('first.linked');
    run('cc', ['-g', '-c', 'sample.c', '-o', linked]);
    run('cc', ['-g', linked, '-o', join(examples, 'previous')]);
    const archived = obj('second.archived');
    run('cc', ['-g', '-c', 'sample.c', '-o', archived]);
    run('ar', ['rcs', join(deps, 'libsample.rlib'), archived]);
    for (const name of ['third.retired', 'fourth.linked', 'fifth.archived', 'sixth.recent']) {
      touchFile(obj(name), name.endsWith('.recent') ? Date.now() : old.getTime());
    }
    for (const file of [linked, archived]) utimesSync(file, old, old);
    const orphan = join(deps, 'other.cgu.unknown.rcgu.o');
    touchFile(orphan, old.getTime());
    const unsupported = join(deps, 'libbroken.a');
    writeFileSync(unsupported, 'invalid archive');
    assert.deepEqual(collectGcPlan(profileDir).deps, []);
    rmSync(unsupported);
    assert.deepEqual(collectGcPlan(profileDir, { triple: 'x86_64-unknown-linux-gnu' }).deps, []);
    const result = runCargoTargetGc({ targetDir: root, profile, skipIfBusy: false });
    assert.deepEqual(result.removed, [obj('third.retired')]);
    assert.equal(existsSync(obj('third.retired')), false);
    // When the saved image goes away, the generation it referenced expires.
    rmSync(join(examples, 'previous'));
    assert.deepEqual(new Set(collectGcPlan(profileDir).deps), new Set([linked, obj('fourth.linked')]));

    // A missing Cargo fingerprint does not invalidate a retained archive's
    // reference to a loose debug object.
    const hashed = join(deps, 'sample-cccccccccccccccc.unit.oldhash.rcgu.o');
    writeFileSync(hashed, readFileSync(archived));
    utimesSync(hashed, old, old);
    run('ar', ['rcs', join(deps, 'libsaved.a'), hashed]);
    assert.ok(!collectGcPlan(profileDir).deps.includes(hashed));
  } finally {
    cleanup();
  }
});

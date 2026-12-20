// On macOS rustc can leave loose objects for the linker debug map. Different
// incremental compilations can share the same Cargo hash and codegen unit.
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const objectSuffix = '.rcgu.o';
export const splitDebugObjectName = /^([\w-]+)\.[a-z0-9]+\.([a-z0-9]+)\.rcgu\.o$/;
const machoMagic = new Set([
  0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

// Debug maps store the object path in the Mach-O string table. Match its
// literal basename, including in universal binaries and archive(member)
// references. Additional matches only make retention more conservative.
function scanImage(path, buffer, visit) {
  const fd = openSync(path, 'r');
  try {
    if (readSync(fd, buffer, 0, 4, 0) !== 4 || !machoMagic.has(buffer.readUInt32BE(0))) return;
    let position = 0;
    let carry = 0;
    for (;;) {
      const size = readSync(fd, buffer, carry, buffer.length - carry, position);
      if (!size) break;
      position += size;
      const chunk = buffer.subarray(0, carry + size);
      let end = chunk.indexOf(objectSuffix);
      while (end !== -1) {
        const prefix = chunk.toString('latin1', Math.max(0, end - 255), end);
        const name = /[\w-]+\.[a-z0-9]+\.[a-z0-9]+$/.exec(prefix)?.[0];
        if (name) visit(name + objectSuffix);
        end = chunk.indexOf(objectSuffix, end + objectSuffix.length);
      }
      // A macOS basename is at most 255 bytes and may straddle reads.
      carry = Math.min(chunk.length, 255);
      chunk.copy(buffer, 0, chunk.length - carry);
    }
  } finally {
    closeSync(fd);
  }
}

function collectConsumers(dir, archives, images, seen) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'incremental' && entry.name !== '.fingerprint') {
        collectConsumers(path, archives, images, seen);
      }
      continue;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (/\.(?:o|d|rmeta)$/.test(entry.name)) continue;
    const stat = statSync(path);
    if (!stat.isFile()) continue;
    const archive = /\.(?:rlib|a)$/.test(entry.name);
    const inode = `${stat.dev}:${stat.ino}:${archive}`;
    if (seen.has(inode)) continue;
    seen.add(inode);
    if (archive) archives.push(path);
    else images.push(path);
  }
}

export function planSplitDebugObjectPrune(profileDir, objects, cutoffMs) {
  const generations = new Map();
  for (const { crate, generation } of objects) {
    if (!generations.has(crate)) generations.set(crate, new Set());
    generations.get(crate).add(generation);
  }
  try {
    const expired = objects.filter(({ path, crate, orphan }) =>
      (orphan || generations.get(crate).size > 1) && statSync(path).mtimeMs <= cutoffMs);
    if (!expired.length) return [];

    // A reference to one unit pins its entire generation. Individual unit
    // IDs can change when rustc repartitions the crate.
    const live = new Map();
    const visit = name => {
      const match = splitDebugObjectName.exec(name);
      if (!match || !generations.get(match[1])?.has(match[2])) return;
      if (!live.has(match[1])) live.set(match[1], new Set());
      live.get(match[1]).add(match[2]);
    };

    const archives = [];
    const images = [];
    collectConsumers(profileDir, archives, images, new Set());
    // Inspect archive tables in batches without reading the object payloads.
    for (let i = 0; i < archives.length; i += 32) {
      const batch = archives.slice(i, i + 32);
      const result = spawnSync('/usr/bin/otool', ['-arch', 'all', '-av', ...batch], {
        encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      });
      if (result.status !== 0 || result.stderr) {
        throw new Error('Could not inspect retained archive members');
      }
      const inspected = new Set();
      for (const line of result.stdout.split('\n')) {
        if (line.startsWith('Archive : ')) inspected.add(line.slice(10).replace(/ \(architecture [^)]+\)$/, ''));
        // Unresolved BSD/GNU long names cannot establish liveness.
        if (/\s(?:#1\/|\/)\d+$/.test(line)) throw new Error('Unresolved archive member name');
        if (line.endsWith(objectSuffix)) visit(line.trimEnd().split(/\s+/).at(-1));
      }
      if (!batch.every(path => inspected.has(path))) throw new Error('Incomplete archive listing');
    }
    const remaining = expired.filter(obj => !live.get(obj.crate)?.has(obj.generation));
    if (!remaining.length) return [];
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (const path of images) scanImage(path, buffer, visit);
    return remaining.filter(({ crate, generation, orphan }) =>
      (orphan || live.has(crate)) && !live.get(crate)?.has(generation))
      .map(entry => entry.path);
  } catch (error) {
    console.warn(`[target-gc] Skipping split debug object cleanup: ${error.message}`);
    return [];
  }
}

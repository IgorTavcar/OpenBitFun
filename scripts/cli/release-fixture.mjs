// Tiny archives with the same paths and platform split as the signed CLI releases.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { releaseFiles, releasePlatforms } from '../release-assets.mjs';

export function makeReleaseArchives(root, version) {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const viewer = path.join(repoRoot, 'third_party/glass/web');
  const expected = new Map();
  const hash = data => createHash('sha256').update(data).digest('hex');
  for (const platform of releasePlatforms) {
    const file = releaseFiles(version, platform).cli;
    const stem = file.replace(/\.(tar\.gz|zip)$/, '');
    const pkg = path.join(root, stem);
    const unit = path.join(pkg, 'resources/openbitfun-rd-stream');
    const windows = platform.os === 'windows';
    const suffix = windows ? '.exe' : '';
    const files = {};
    for (const entry of [
      ...(platform.os === 'linux' ? ['libglass_gst.so'] : []),
      'openbitfun-rd-stream' + suffix, 'third-party/glass/LICENSE', 'third-party/glass/NOTICES.txt',
      ...fs.readdirSync(viewer).map(file => 'viewer/' + file),
    ]) {
      const bytes = file + entry + (windows ? '\r\n' : '\n');
      fs.mkdirSync(path.dirname(path.join(unit, entry)), { recursive: true });
      fs.writeFileSync(path.join(unit, entry), bytes);
      files[entry] = hash(bytes);
    }
    fs.writeFileSync(path.join(pkg, 'openbitfun' + suffix), stem);
    expected.set(platform.key, { entrypointSha256: hash(stem), files });
    for (const sidecar of ['.sha256', '.sig', '.sha256.sig']) {
      fs.writeFileSync(path.join(root, file + sidecar), 'fixture');
    }
    if (windows) execFileSync('zip', ['-qr', file, stem], { cwd: root, windowsHide: true });
    else execFileSync('tar', ['-czf', file, stem], { cwd: root, windowsHide: true });
  }
  return expected;
}

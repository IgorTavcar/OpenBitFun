// The CLI updates this directory as a unit, independently of the plugin host.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildLinuxGst, glass, glassNotices, linuxGst, verifyMediaPackage } from '../remote-desktop-package.mjs';

const [source, output, verification, release] = process.argv.slice(2);
const linux = process.platform === 'linux';
if (source === '--build-linux-gst') {
  buildLinuxGst(output);
  process.exit(0);
}
const binary = process.platform === 'win32' ? 'openbitfun-rd-stream.exe' : 'openbitfun-rd-stream';
if (!source || !output) throw new Error('Expected a release directory and a staging directory');
if (source === '--verify') {
  verifyMediaPackage(output, { cli: true, linux });
  if (verification === '--source') {
    for (const file of linux ? [binary, linuxGst] : [binary]) {
      if (!readFileSync(join(release, file)).equals(readFileSync(join(output, file)))) {
        throw new Error('Installed Remote Desktop file differs from its source: ' + file);
      }
    }
  }
  // Run only during native archive smoke tests. The passive probe needs
  // neither an attached display nor an OS capture or input grant.
  if (verification === '--probe') {
    const result = spawnSync(join(output, binary), ['--probe'], {
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
    });
    if (result.status !== 0) {
      throw new Error(`Packaged Remote Desktop process could not start: ${result.error?.message ?? result.stderr}`);
    }
    const info = JSON.parse(result.stdout);
    if (!Number.isInteger(info.protocol) || !['screen', 'input', 'portal', 'hevc'].every(k => typeof info[k] === 'boolean')) {
      throw new Error('Invalid packaged Remote Desktop probe response');
    }
  }
  process.exit(0);
}
const notices = join(output, 'third-party/glass');
mkdirSync(notices, { recursive: true });
copyFileSync(join(source, binary), join(output, binary));
if (linux) copyFileSync(join(source, linuxGst), join(output, linuxGst));
if (process.platform !== 'win32') chmodSync(join(output, binary), 0o755);
for (const name of glassNotices) copyFileSync(join(glass, name), join(notices, name));
cpSync(join(glass, 'web'), join(output, 'viewer'), { recursive: true });
verifyMediaPackage(output, { cli: true, linux });

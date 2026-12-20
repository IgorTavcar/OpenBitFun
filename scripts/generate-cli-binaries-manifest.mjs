#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseFiles, releasePlatforms } from './release-assets.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { glass, glassNotices, linuxGst } from './remote-desktop-package.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) {
    throw new Error(`Missing required option: ${name}`);
  }
  return process.argv[index + 1];
}

// The release job runs on Linux for every platform. Read the artifacts
// themselves so Windows line endings and macOS signing stay byte-exact.
function digest(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error(`Missing CLI release file: ${file}`);
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function describeRemoteDesktop(archive, linux) {
  const staging = fs.mkdtempSync(path.join(tmpdir(), 'openbitfun-verify-'));
  const windows = archive.endsWith('.zip');
  const suffix = windows ? '.exe' : '';
  try {
    if (windows) {
      execFileSync('unzip', ['-q', archive, '-d', staging], { windowsHide: true });
    } else {
      execFileSync('tar', ['-xzf', archive, '-C', staging], { windowsHide: true });
    }
    const root = path.join(staging, path.basename(archive, windows ? '.zip' : '.tar.gz'));
    const viewer = fs.readdirSync(path.join(glass, 'web')).sort();
    if (!viewer.includes('index.html')) throw new Error('Missing Remote Desktop viewer entry point');
    const files = [
      'openbitfun-rd-stream' + suffix,
      ...(linux ? [linuxGst] : []),
      ...glassNotices.map(file => 'third-party/glass/' + file),
      ...viewer.map(file => 'viewer/' + file),
    ];
    const unit = path.join(root, 'resources/openbitfun-rd-stream');
    return {
      entrypointSha256: digest(path.join(root, 'openbitfun' + suffix)),
      files: Object.fromEntries(files.map(file => [file, digest(path.join(unit, file))])),
    };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function writeCliManifest({ linux }) {
  const assetsDir = path.resolve(option('--assets-dir'));
  const version = option('--version');
  const tag = option('--tag');
  const repo = option('--repo');
  const out = path.resolve(option('--out'));
  const releaseBase = `https://github.com/${repo}/releases/download/${tag}`;

  function asset(filename) {
    const absolutePath = path.join(assetsDir, filename);
    if (!fs.existsSync(absolutePath)) {
      throw new Error(`Required CLI release asset was not found: ${absolutePath}`);
    }
    const checksum = `${filename}.sha256`;
    const checksumPath = path.join(assetsDir, checksum);
    if (!fs.existsSync(checksumPath)) {
      throw new Error(`Required CLI checksum was not found: ${checksumPath}`);
    }
    const entry = {
      filename,
      url: `${releaseBase}/${filename}`,
      sha256Url: `${releaseBase}/${checksum}`,
    };
    // Keep the v1 shape readable by existing clients. Only releases which
    // verify the actual packaged media bytes advertise this optional unit.
    if (process.argv.includes('--require-remote-desktop')) {
      entry.remoteDesktop = describeRemoteDesktop(absolutePath, linux);
    }
    const checksumSignature = `${checksum}.sig`;
    if (process.argv.includes('--require-signatures')) {
      for (const sidecar of [checksumSignature, `${filename}.sig`]) {
        if (!fs.statSync(path.join(assetsDir, sidecar), { throwIfNoEntry: false })?.size) {
          throw new Error(`Missing CLI signature: ${sidecar}`);
        }
      }
    }
    if (fs.existsSync(path.join(assetsDir, checksumSignature))) {
      entry.sha256SigUrl = `${releaseBase}/${checksumSignature}`;
    }
    // Signature is optional: forks build without the release key. A checksum
    // proves only that the transfer was intact, since whoever serves the archive
    // serves the checksum too; the signature is what a mirror cannot forge.
    const signature = `${filename}.sig`;
    if (fs.existsSync(path.join(assetsDir, signature))) {
      entry.sigUrl = `${releaseBase}/${signature}`;
    }
    return entry;
  }

  // Linux clients have always requested a separate manifest.
  const platforms = releasePlatforms.filter(({ os }) => (os === 'linux') === linux);
  const manifest = {
    schemaVersion: 1,
    version,
    tag,
    platforms: Object.fromEntries(
      platforms.map((platform) => [
        platform.key,
        { target: platform.target, cli: asset(releaseFiles(version, platform).cli) },
      ])
    ),
  };

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`Generated CLI binaries manifest: ${out}`);
}

if (fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeCliManifest({ linux: false });
}

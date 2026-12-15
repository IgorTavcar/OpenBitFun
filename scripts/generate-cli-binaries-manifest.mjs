#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseFiles, releasePlatforms } from './release-assets.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) {
    throw new Error(`Missing required option: ${name}`);
  }
  return process.argv[index + 1];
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

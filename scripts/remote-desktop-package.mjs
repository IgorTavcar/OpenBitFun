// The Link viewer and license texts must stay in sync with the media process.
// Check the staged files (or the freshly extracted CLI archive), independently
// of whether the optional legacy Sunshine cache was present on the builder.
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const glass = fileURLToPath(new URL('../third_party/glass/', import.meta.url));
export const glassNotices = ['LICENSE', 'NOTICES.txt'];
export const linuxGst = 'libglass_gst.so';

// The cdylib owns its lockfile and links only the Linux system GStreamer ABI.
// Keep normal workspaces and headless runtimes free of this dependency.
export function buildLinuxGst(target, overrides = {}) {
  const env = { ...process.env, ...overrides };
  const root = resolve(glass, '../..');
  const dir = resolve(root, env.CARGO_TARGET_DIR || 'target');
  const triple = target || env.CARGO_BUILD_TARGET;
  execFileSync('cargo', [
    'build', '--locked', '--release', '--manifest-path', join(glass, 'gst/Cargo.toml'),
    '--target-dir', dir, ...(triple ? ['--target', triple] : []),
  ], { cwd: root, env, stdio: 'inherit', windowsHide: true });
  const library = join(dir, triple || '', 'release', linuxGst);
  requireFile(library);
  return library;
}

function requireFile(path, executable = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size || (executable && !(stat.mode & 0o111))) {
    throw new Error(`Missing or invalid Remote Desktop package file: ${path}`);
  }
}

function verifyCopy(source, installed) {
  requireFile(installed);
  if (!readFileSync(source).equals(readFileSync(installed))) {
    throw new Error(`Stale Remote Desktop package file: ${installed}`);
  }
}

export function verifyMediaPackage(bin, {
  resources = bin, cli = false, windows = process.platform === 'win32', linux = false,
} = {}) {
  const suffix = windows ? '.exe' : '';
  const executable = !windows && process.platform !== 'win32';
  requireFile(join(bin, 'openbitfun-rd-stream' + suffix), executable);
  if (linux) requireFile(join(bin, linuxGst));
  if (!cli) requireFile(join(bin, 'openbitfun-rd-service' + suffix), executable);
  const viewer = join(resources, cli ? 'viewer' : 'remote-desktop/viewer');
  const source = join(glass, 'web');
  const files = readdirSync(source);
  if (!files.includes('index.html')) throw new Error('Missing Remote Desktop viewer entry point');
  for (const file of files) verifyCopy(join(source, file), join(viewer, file));
  for (const file of glassNotices) verifyCopy(join(glass, file), join(resources, 'third-party/glass', file));
}

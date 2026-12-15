// Public downloads share one naming scheme. Keep Rust target triples and
// installed clients' manifest keys independent of the names shown on GitHub.
import { existsSync, realpathSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const matrix = JSON.parse(readFileSync(new URL('./desktop-package-platforms.json', import.meta.url)));
const labels = {
  'macos-arm64': 'macOS · Apple silicon (M series, arm64)',
  'macos-x64': 'macOS · Intel (x64)',
  'windows-x64': 'Windows · x64',
  'linux-x64': 'Linux · x64 (x86_64)',
  'linux-arm64': 'Linux · ARM64 (aarch64)',
};

export const releasePlatforms = Object.entries(labels).map(([name, label]) => {
  const { target } = matrix.find((item) => item.name === name);
  const os = name.split('-')[0];
  const key = `${os === 'macos' ? 'darwin' : os}-${target.split('-')[0]}`;
  return { name, label, os, key, target };
});

export function releaseFiles(version, platform) {
  if (!/^[0-9][A-Za-z0-9.-]*$/.test(version)) {
    throw new Error(`Release asset version is not preserved verbatim by GitHub: ${version}`);
  }
  const { name, os } = platform;
  const desktop = `OpenBitFun-Desktop-${version}-${name}`;
  const cli = `OpenBitFun-CLI-${version}-${name}`;
  return {
    installer: desktop + { macos: '.dmg', windows: '.exe', linux: '.tar.gz' }[os],
    updater: os === 'macos' ? `${desktop}.app.tar.gz` : undefined,
    cli: cli + (os === 'windows' ? '.zip' : '.tar.gz'),
  };
}

// The archive root and the signed checksum must use the public name from the start.
if (existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , version, target] = process.argv;
  const platform = releasePlatforms.find((item) => item.target === target);
  if (!platform) throw new Error(`Unsupported CLI release target: ${target}`);
  console.log(releaseFiles(version, platform).cli.replace(/\.(tar\.gz|zip)$/, ''));
}

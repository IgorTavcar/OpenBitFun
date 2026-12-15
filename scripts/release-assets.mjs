// Local packages, CI builds and GitHub downloads all use these filenames.
// Rust target triples and installed clients' manifest keys stay independent.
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

export function desktopArchitecture(target) {
  const cpu = target.split('-')[0];
  if (cpu === 'aarch64' || cpu === 'arm64') return 'arm64';
  if (cpu === 'x86_64' || cpu === 'x64') return 'x64';
  throw new Error(`Unsupported desktop architecture: ${target}`);
}

export function desktopPackageFiles({ appName = 'OpenBitFun', version, os, arch }) {
  if (!/^[0-9][A-Za-z0-9.-]*$/.test(version)) {
    throw new Error(`Release asset version is not preserved verbatim by GitHub: ${version}`);
  }
  const extension = { macos: '.dmg', windows: '.exe', linux: '.tar.gz' }[os];
  if (!extension) throw new Error(`Unsupported desktop platform: ${os}`);
  const desktop = `${appName}-Desktop-${version}-${os}-${desktopArchitecture(arch)}`;
  return {
    installer: desktop + extension,
    updater: os === 'macos' ? `${desktop}.app.tar.gz` : undefined,
  };
}

export function releaseFiles(version, { name, os, target }) {
  return {
    ...desktopPackageFiles({ version, os, arch: target }),
    cli: `OpenBitFun-CLI-${version}-${name}` + (os === 'windows' ? '.zip' : '.tar.gz'),
  };
}

// Shell producers use either the CLI directory stem or a full desktop filename.
if (existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , version, target, kind = 'cli'] = process.argv;
  const platform = releasePlatforms.find((item) => item.target === target);
  if (!platform) throw new Error(`Unsupported release target: ${target}`);
  const files = releaseFiles(version, platform);
  if (kind === 'cli') console.log(files.cli.replace(/\.(tar\.gz|zip)$/, ''));
  else if ((kind === 'installer' || kind === 'updater') && files[kind]) console.log(files[kind]);
  else throw new Error(`Unsupported release file: ${target} ${kind}`);
}

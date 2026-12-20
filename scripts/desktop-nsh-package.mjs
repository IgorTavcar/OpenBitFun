#!/usr/bin/env node
// Packages the native desktop app for this machine's OS: forwards every
// argument (`--profile release|release-fast`, `--target <triple>`,
// `--skip-build`, `--no-web`, `--updater-archive`) to `package-desktop-nsh-<os>.mjs`.
// `pnpm run desktop:build` and `desktop:build:release-fast` use it.
const scripts = {
  darwin: 'package-desktop-nsh-macos.mjs',
  win32: 'package-desktop-nsh-windows.mjs',
  linux: 'package-desktop-nsh-linux.mjs',
};

const script = scripts[process.platform];
if (!script) {
  console.error(`[desktop-package] The native desktop app has no package for ${process.platform}`);
  process.exit(1);
}

try {
  await import(`./${script}`);
} catch (error) {
  console.error(`[desktop-package] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

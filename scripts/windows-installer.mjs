#!/usr/bin/env node
// Builds the Windows Inno Setup 6 installer (`ISCC.exe`) wrapping the packaged
// desktop directory (`target/desktop-nsh/windows/<Name>/`).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopPackageFiles } from "./release-assets.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const INNO_SCRIPT_PATH = join(root, "src/apps/desktop/installer/windows.iss");

export function windowsInstallerBaseName({ appName, version, arch }) {
  return windowsInstallerFilename({ appName, version, arch }).slice(0, -4);
}

export function windowsInstallerFilename({ appName, version, arch }) {
  return desktopPackageFiles({ appName, version, os: "windows", arch }).installer;
}

/**
 * Locates Inno Setup 6 `ISCC.exe` via `ISCC_PATH`, `PATH`, or standard install
 * directories. Returns `null` if Inno Setup is not installed.
 */
export function findIscc({ env = process.env, exists = existsSync, probePath = true } = {}) {
  const candidates = [
    env.ISCC_PATH,
    env["ProgramFiles(x86)"] ? win32.join(env["ProgramFiles(x86)"], "Inno Setup 6", "ISCC.exe") : null,
    env.ProgramFiles ? win32.join(env.ProgramFiles, "Inno Setup 6", "ISCC.exe") : null,
    env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, "Programs", "Inno Setup 6", "ISCC.exe") : null,
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }

  if (probePath && process.platform === "win32") {
    const res = spawnSync("where.exe", ["ISCC.exe"], { encoding: "utf8", windowsHide: true });
    if (res.status === 0) {
      const first = String(res.stdout ?? "")
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean);
      if (first && exists(first)) return first;
    }
  }
  return null;
}

export function buildIsccArgs({
  sourceDir,
  outputDir,
  identity,
  version,
  arch,
  executable,
  iconPath,
  signingShell,
  scriptPath = INNO_SCRIPT_PATH,
}) {
  const displayName = identity?.displayName || "OpenBitFun";
  const publisher = identity?.publisher || `${displayName} Team`;
  const bundleId = identity?.bundleId || "com.openbitfun.desktop";
  const installDirName = identity?.fileStem || displayName;
  const baseName = windowsInstallerBaseName({ appName: installDirName, version, arch });
  const isArm64 = arch === "arm64";
  const archToken = isArm64 ? "arm64" : "x64compatible";
  // Match the updater's UTF-16LE PowerShell invocation. The program is
  // embedded in Setup, with install paths passed separately as data.
  const cleanup = readFileSync(join(dirname(INNO_SCRIPT_PATH), "prune-web-bundle.ps1"), "utf8");

  const defines = [
    "PruneWebBundle=" + Buffer.from(cleanup, "utf16le").toString("base64"),
    `AppName=${displayName}`,
    `AppVersion=${version}`,
    `AppPublisher=${publisher}`,
    `AppId=${bundleId}`,
    `AppExeName=${executable}`,
    `InstallDirName=${installDirName}`,
    `OutputBaseFilename=${baseName}`,
    `SourceDir=${resolve(sourceDir)}`,
    `OutputDir=${resolve(outputDir)}`,
    `ArchAllowed=${archToken}`,
    `ArchInstallIn64BitMode=${archToken}`,
  ];
  if (iconPath && existsSync(iconPath)) {
    defines.push(`AppIcon=${resolve(iconPath)}`);
  }

  const args = defines.map(d => `/D${d}`);
  if (signingShell) {
    // Inno embeds its temporary Setup executable before writing the outer EXE.
    // Supply the signer to ISCC so both it and the uninstaller are signed too.
    const quote = value => `$q${value.replaceAll("$", () => "$$")}$q`;
    const signer = join(root, "scripts/ci/sign-windows.ps1");
    args.push("/DSignWindowsSetup",
      `/Sopenbitfun=${quote(signingShell)} -NoProfile -NonInteractive -File ${quote(signer)} -Path $f`);
  }
  return [...args, resolve(scriptPath)];
}

export function buildWindowsInstaller({
  sourceDir,
  outputDir,
  identity,
  version,
  arch,
  executable,
  iconPath,
  signingShell,
  isccPath = findIscc(),
  run,
}) {
  if (!isccPath) {
    return { built: false, outputPath: null, reason: "iscc-not-found" };
  }
  const appName = identity?.fileStem || identity?.displayName || "OpenBitFun";
  const outputPath = join(outputDir, windowsInstallerFilename({ appName, version, arch }));
  const args = buildIsccArgs({
    sourceDir,
    outputDir,
    identity,
    version,
    arch,
    executable,
    iconPath,
    signingShell,
  });
  run(isccPath, args);
  return { built: true, outputPath, reason: "ok" };
}

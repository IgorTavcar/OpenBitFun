#!/usr/bin/env node
// Packages the native NSH desktop app for Windows:
//   - `target/desktop-nsh/windows/<Name>/`
//   - `target/desktop-nsh/<Name>-nsh_<version>_<arch>-windows.zip`
//   - `target/desktop-nsh/<Name>-nsh_<version>_<arch>-windows-installer.exe`
// (`OpenBitFun` for the default product).
//
// Layout (what `nsh-windows-app` and the backend look for; see
// `scripts/desktop-nsh-package-common.mjs`):
//   <binaryName>.exe                     the NSH runner (`openbitfun-nsh`, Win32 + WebView2),
//                                        named like the product's legacy executable
//                                        (`openbitfun-desktop.exe`): shortcuts and existing
//                                        installations keep pointing at it
//   openbitfun_desktop_lib.dll           the backend, loaded in-process
//   nsh\{bundle.nshc,app.json,assets,icon.ico}   the UI bundle (app.json: product id/name)
//   nsh-web\                             the same UI for browsers/phones (OBP)
//   resources\{worker_host.js,ext-host\extension-host.js,dsh-profile\}
// `<Name>.package.json` next to the directory records the profile, target and
// product it was built for.
//
// Usage: node scripts/package-desktop-nsh-windows.mjs [--profile release|release-fast]
//          [--target x86_64-pc-windows-msvc] [--skip-build] [--no-installer]
//          [--product-config <product.jsonc>]
// Requires Rust 1.97 or newer for the NSH crates and
// the WebView2 runtime on the machine that runs the app.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  backendResources,
  buildAll,
  cargoOutDir,
  copyResources,
  copyUiBundle,
  dshProfileResource,
  parseArgs,
  productIcon,
  requireFiles,
  resolvePackageProduct,
  root,
  run,
  runDesktopTargetGc,
  writePackageInfo,
  writeWebBundleManifest,
} from "./desktop-nsh-package-common.mjs";
import {
  buildWindowsInstaller,
  findIscc,
} from "./windows-installer.mjs";

const options = parseArgs();
const { identity, productEnv } = resolvePackageProduct(options);
const crossTarget = options.target && options.target.includes("windows");
if (process.platform !== "win32" && !crossTarget) {
  console.error("package-desktop-nsh-windows: run on Windows, or pass --target <triple>-pc-windows-*");
  process.exit(1);
}

const outDir = join(root, "target/desktop-nsh");
const nshOut = join(outDir, "nsh-release");
const webOut = join(outDir, "web-release");
if (!options.skipBuild) await buildAll({ ...options, nshOut, webOut, productEnv, identity });

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const appName = identity.fileStem;
const executable = `${identity.binaryName}.exe`;
const app = join(outDir, "windows", appName);
rmSync(app, { recursive: true, force: true });
mkdirSync(join(app, "nsh"), { recursive: true });

const runner = join(cargoOutDir(options), "openbitfun-nsh.exe");
const dll = join(cargoOutDir(options, productEnv), "openbitfun_desktop_lib.dll");
requireFiles([runner, dll, join(nshOut, "bundle.nshc")]);
cpSync(runner, join(app, executable));
cpSync(dll, join(app, "openbitfun_desktop_lib.dll"));
copyUiBundle(nshOut, join(app, "nsh"), identity);
const icon = productIcon(identity, "windows");
if (existsSync(icon)) cpSync(icon, join(app, "nsh/icon.ico"));

writeWebBundleManifest(join(webOut, "OpenBitFun"), identity);
copyResources(
  backendResources({
    webSite: join(webOut, "OpenBitFun"),
    dshProfile: dshProfileResource(),
  }),
  app,
);

const arch = (options.target ?? process.arch).includes("aarch64") || process.arch === "arm64" ? "arm64" : "x64";
writePackageInfo(app, { ...options, identity, version: pkg.version, inBundle: true, executable });
const archive = join(outDir, `${appName}-nsh_${pkg.version}_${arch}-windows.zip`);
rmSync(archive, { force: true });
if (!options.noArchive) {
  if (process.platform === "win32") {
    run("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Compress-Archive -Path '${app}' -DestinationPath '${archive}'`,
    ]);
  } else {
    run("zip", ["-qr", archive, appName], { cwd: join(outDir, "windows") });
  }
}

let installer = null;
if (!options.noInstaller && process.platform === "win32") {
  const isccPath = findIscc();
  if (isccPath) {
    const result = buildWindowsInstaller({
      sourceDir: app,
      outputDir: outDir,
      identity,
      version: pkg.version,
      arch,
      executable,
      iconPath: existsSync(icon) ? icon : undefined,
      isccPath,
      run,
    });
    installer = result.outputPath;
  } else {
    console.warn(
      "[desktop-package] Inno Setup 6 (ISCC.exe) not found; skipping Windows installer. "
        + "Install via `winget install JRSoftware.InnoSetup` or set ISCC_PATH.",
    );
  }
}

console.log(
  installer
    ? `packaged ${app}\narchive ${archive}\ninstaller ${installer}`
    : `packaged ${app}\narchive ${archive}`,
);
if (!options.skipBuild) {
  runDesktopTargetGc({ profile: options.profileDir, target: options.target, productEnv });
}

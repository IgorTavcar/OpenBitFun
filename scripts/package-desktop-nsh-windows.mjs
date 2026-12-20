#!/usr/bin/env node
// Packages the native NSH desktop app for Windows:
//   - `target/desktop-nsh/windows/<Name>/`
//   - `target/desktop-nsh/<Name>-Desktop-<version>-windows-<arch>.exe`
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
//          [--target x86_64-pc-windows-msvc] [--skip-build] [--no-web] [--no-installer]
//          [--product-config <product.jsonc>]
// Requires Rust 1.97 or newer for the NSH crates and
// the WebView2 runtime on the machine that runs the app.

import { verifyMediaPackage } from "./remote-desktop-package.mjs";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { desktopArchitecture } from "./release-assets.mjs";
import {
  backendResources,
  backendEnv,
  cargoOutDir,
  copyResources,
  copyUiBundle,
  dshProfileResource,
  packageTargetTriple,
  parseArgs,
  prepareDesktopPackage,
  preserveLegacyPackages,
  productIcon,
  remoteDesktopResource,
  requireFiles,
  resolvePackageProduct,
  root,
  run,
  runDesktopTargetGc,
  writePackageInfo,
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

const buildInstaller = !options.noInstaller && process.platform === "win32";
const isccPath = buildInstaller ? findIscc() : null;
if (buildInstaller && !isccPath) {
  throw new Error("Inno Setup 6 (ISCC.exe) is required. Install it or set ISCC_PATH.");
}

const outDir = join(root, "target/desktop-nsh");
const { nshOut, webSite } = await prepareDesktopPackage(outDir, options, productEnv, identity);

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const appName = identity.fileStem;
const executable = `${identity.binaryName}.exe`;
const app = join(outDir, "windows", appName);
rmSync(app, { recursive: true, force: true });
mkdirSync(join(app, "nsh"), { recursive: true });

const backendDir = cargoOutDir(options, backendEnv(productEnv));
const runner = join(cargoOutDir(options), "openbitfun-nsh.exe");
const dll = join(backendDir, "openbitfun_desktop_lib.dll");
const rdService = join(backendDir, "openbitfun-rd-service.exe");
const rdStream = join(backendDir, "openbitfun-rd-stream.exe");
requireFiles([runner, dll, rdStream, rdService, join(nshOut, "bundle.nshc")]);
cpSync(rdStream, join(app, "openbitfun-rd-stream.exe"));
cpSync(runner, join(app, executable));
cpSync(dll, join(app, "openbitfun_desktop_lib.dll"));
cpSync(rdService, join(app, "openbitfun-rd-service.exe"));
copyUiBundle(nshOut, join(app, "nsh"), identity);
const icon = productIcon(identity, "windows");
if (existsSync(icon)) cpSync(icon, join(app, "nsh/icon.ico"));

const target = packageTargetTriple(options.target);
copyResources(
  backendResources({
    webSite,
    dshProfile: dshProfileResource(),
    remoteDesktop: remoteDesktopResource({ target }),
  }),
  app,
);

verifyMediaPackage(app, { windows: true });
writePackageInfo(app, { ...options, identity, version: pkg.version, inBundle: true, executable });
console.log(`packaged ${app}`);
if (buildInstaller) {
  const arch = desktopArchitecture(target);
  const installer = buildWindowsInstaller({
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
  if (!installer.built) throw new Error(`Cannot build Windows installer: ${installer.reason}`);
  requireFiles([installer.outputPath]);
  preserveLegacyPackages(outDir, { appName, version: pkg.version, os: "windows", arch });
  console.log(`installer ${installer.outputPath}`);
}
if (!options.skipBuild) {
  runDesktopTargetGc({ profile: options.profileDir, target: options.target, productEnv });
}

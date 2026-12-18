#!/usr/bin/env node
// Packages the native NSH desktop app for Linux: `target/desktop-nsh/linux/<Name>/`
// and `target/desktop-nsh/<Name>-Desktop-<version>-linux-<arch>.tar.gz` (`OpenBitFun` for
// the default product).
//
// Layout (what `nsh-linux-app` and the backend look for; see
// `scripts/desktop-nsh-package-common.mjs`):
//   openbitfun-nsh                       the NSH runner (GTK 4 + WebKitGTK 6)
//   libopenbitfun_desktop_lib.so         the backend, loaded in-process
//   nsh/{bundle.nshc,app.json,assets}    the UI bundle (app.json: product id/name)
//   nsh-web/                             the same UI for browsers/phones (OBP)
//   resources/{worker_host.js,ext-host/extension-host.js,dsh-profile/}
//   <productId>.desktop, <productId>.png desktop entry and icon for an installer
//   <productId>-nsh.apparmor             WebKit sandbox profile for /opt/<productId>
//
// Usage: node scripts/package-desktop-nsh-linux.mjs [--profile release|release-fast]
//          [--target x86_64-unknown-linux-gnu] [--skip-build] [--product-config <product.jsonc>]
// Build dependencies: GTK 4, libadwaita and WebKitGTK 6 development packages
// (see the `desktop-nsh-linux` CI job). The native updater replaces this
// portable package in a writable installation directory.

import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { desktopPackageFiles } from "./release-assets.mjs";
import {
  backendResources,
  buildAll,
  cargoOutDir,
  copyResources,
  copyUiBundle,
  dshProfileResource,
  packageTargetTriple,
  parseArgs,
  preserveLegacyPackages,
  productIcon,
  remoteDesktopResource,
  requireFiles,
  resolvePackageProduct,
  root,
  run,
  runDesktopTargetGc,
  writePackageInfo,
  writeWebBundleManifest,
} from "./desktop-nsh-package-common.mjs";

const options = parseArgs();
const { identity, productEnv } = resolvePackageProduct(options);
const crossTarget = options.target && options.target.includes("linux");
if (process.platform !== "linux" && !crossTarget) {
  console.error("package-desktop-nsh-linux: run on Linux, or pass --target <triple>-unknown-linux-gnu");
  process.exit(1);
}

const outDir = join(root, "target/desktop-nsh");
const nshOut = join(outDir, "nsh-release");
const webOut = join(outDir, "web-release");
if (!options.skipBuild) await buildAll({ ...options, nshOut, webOut, productEnv, identity });

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const appName = identity.fileStem;
const app = join(outDir, "linux", appName);
rmSync(app, { recursive: true, force: true });
mkdirSync(join(app, "nsh"), { recursive: true });

const runner = join(cargoOutDir(options), "openbitfun-nsh");
const so = join(cargoOutDir(options, productEnv), "libopenbitfun_desktop_lib.so");
const rdService = join(cargoOutDir(options, productEnv), "openbitfun-rd-service");
requireFiles([runner, so, join(nshOut, "bundle.nshc")]);
cpSync(runner, join(app, "openbitfun-nsh"));
chmodSync(join(app, "openbitfun-nsh"), 0o755);
if (existsSync(rdService)) {
  cpSync(rdService, join(app, "openbitfun-rd-service"));
  chmodSync(join(app, "openbitfun-rd-service"), 0o755);
}
cpSync(so, join(app, "libopenbitfun_desktop_lib.so"));
copyUiBundle(nshOut, join(app, "nsh"), identity);

const target = packageTargetTriple(options.target);
writeWebBundleManifest(join(webOut, "OpenBitFun"), identity);
copyResources(
  backendResources({
    webSite: join(webOut, "OpenBitFun"),
    dshProfile: dshProfileResource(),
    remoteDesktop: remoteDesktopResource({ target }),
  }),
  app,
);
const icon = productIcon(identity, "linux");
if (existsSync(icon)) cpSync(icon, join(app, `${identity.productId}.png`));
writeFileSync(
  join(app, `${identity.productId}.desktop`),
  `[Desktop Entry]
Type=Application
Name=${identity.displayName}
Exec=openbitfun-nsh %U
Icon=${identity.productId}
Terminal=false
Categories=Development;
StartupWMClass=${identity.bundleId}
`,
);

// Ubuntu 24.04 restricts the user namespaces WebKitGTK uses to sandbox media pages.
// Administrators can load this profile for a root-owned installation at the named path.
writeFileSync(join(app, `${identity.productId}-nsh.apparmor`), `abi <abi/4.0>,
include <tunables/global>
profile ${identity.productId}-nsh /opt/${identity.productId}/openbitfun-nsh flags=(unconfined) {
  userns,
}
`);

const artifact = { appName, version: pkg.version, os: "linux", arch: target };
writePackageInfo(app, { ...options, identity, version: pkg.version, inBundle: true, executable: "openbitfun-nsh" });
const archive = join(outDir, desktopPackageFiles(artifact).installer);
rmSync(archive, { force: true });
run("tar", ["-czf", archive, "-C", join(outDir, "linux"), appName]);
preserveLegacyPackages(outDir, artifact);
console.log(`packaged ${app}\narchive ${archive}`);
if (!options.skipBuild) {
  runDesktopTargetGc({ profile: options.profileDir, target: options.target, productEnv });
}

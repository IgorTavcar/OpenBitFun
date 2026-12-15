import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  INNO_SCRIPT_PATH,
  buildIsccArgs,
  findIscc,
  windowsInstallerFilename,
} from "./windows-installer.mjs";
import { classifyDesktopReleaseAsset } from "./desktop-release-assets.mjs";

test("Windows builds use the published installer filename from Inno Setup onward", () => {
  const name = windowsInstallerFilename({
    appName: "OpenBitFun",
    version: "2.0.0",
    arch: "x64",
  });
  assert.equal(name, "OpenBitFun-Desktop-2.0.0-windows-x64.exe");
  assert.deepEqual(classifyDesktopReleaseAsset(name), {
    kind: "windows-setup", platform: "windows-x86_64", version: "2.0.0",
  });
  assert.equal(windowsInstallerFilename({ appName: "Acme", version: "2.0.0-beta.6", arch: "arm64" }),
    "Acme-Desktop-2.0.0-beta.6-windows-arm64.exe");
});

test("Inno Setup script exists and buildIsccArgs passes expected defines", () => {
  assert.equal(existsSync(INNO_SCRIPT_PATH), true);
  const script = readFileSync(INNO_SCRIPT_PATH, "utf8");
  assert.match(
    script,
    /\[Run\][\s\S]*Flags:[^\r\n]*\bpostinstall\b[^\r\n]*\brunasoriginaluser\b/,
    "postinstall launch must explicitly request runasoriginaluser",
  );
  assert.doesNotMatch(script, /OutputBaseFilename.*-nsh/i);
  const args = buildIsccArgs({
    sourceDir: "target/desktop-nsh/windows/OpenBitFun",
    outputDir: "target/desktop-nsh",
    identity: {
      displayName: "OpenBitFun",
      fileStem: "OpenBitFun",
      bundleId: "com.openbitfun.desktop",
    },
    version: "2.0.0",
    arch: "x64",
    executable: "openbitfun-desktop.exe",
  });
  assert.ok(args.includes("/DAppName=OpenBitFun"));
  assert.ok(args.includes("/DAppVersion=2.0.0"));
  assert.ok(args.includes("/DAppId=com.openbitfun.desktop"));
  assert.ok(args.includes("/DAppExeName=openbitfun-desktop.exe"));
  assert.ok(args.includes("/DOutputBaseFilename=OpenBitFun-Desktop-2.0.0-windows-x64"));
  assert.ok(args.includes("/DArchAllowed=x64compatible"));
  assert.equal(args.at(-1), INNO_SCRIPT_PATH);
});

test("desktop and Start menu shortcuts use the installed product icon", () => {
  const script = readFileSync(INNO_SCRIPT_PATH, "utf8");
  assert.match(script, /#ifdef AppIcon\s+#define ShortcutIcon "nsh\\icon\.ico"/);
  for (const folder of ["{autodesktop}", "{autoprograms}"]) {
    const shortcut = script.split(/\r?\n/).find(line => line.startsWith('Name: "' + folder));
    assert.ok(shortcut?.includes('IconFilename: "{app}\\{#ShortcutIcon}"'), folder);
  }
});

test("findIscc checks ISCC_PATH and standard Inno Setup 6 directories", () => {
  const expected = "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe";
  assert.equal(
    findIscc({
      env: { "ProgramFiles(x86)": "C:\\Program Files (x86)" },
      exists: p => p === expected,
      probePath: false,
    }),
    expected,
  );
  assert.equal(
    findIscc({
      env: { ISCC_PATH: "D:\\Tools\\ISCC.exe" },
      exists: p => p === "D:\\Tools\\ISCC.exe",
      probePath: false,
    }),
    "D:\\Tools\\ISCC.exe",
  );
  assert.equal(
    findIscc({ env: {}, exists: () => false, probePath: false }),
    null,
  );
});

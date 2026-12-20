import { cp, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { build } from "vite";
import { findMatchingNsh } from "../../../scripts/ci/install-nsh.mjs";
import { applyImportMapNonce, packageNshWebSurface } from "../../../scripts/package-nsh-web-surface.mjs";
import { execFileSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const entry = join(root, "identity");
const generated = join(entry, ".nsh");
const publicFiles = join(root, "public");
const out = join(root, "dist");

await mkdir(generated, { recursive: true });
await copyFile(join(publicFiles, "assets/openbitfun-email-app-icon.png"), join(generated, "logo.png"));
await copyFile(join(publicFiles, "og.png"), join(generated, "market-cover.png"));
const stage = await mkdtemp(join(generated, "identity-"));
const backup = join(stage, "previous");
let keepBackup = false;
try {
  await build({
    configFile: false, root, logLevel: "error", publicDir: false,
    build: {
      lib: { entry: join(root, "src/identityHost.ts"), formats: ["es"], fileName: () => "host.js" },
      outDir: stage, minify: true, emptyOutDir: false,
    },
  });
  await copyFile(join(stage, "host.js"), join(generated, "host.js"));
  const app = await packageNshWebSurface(entry, join(stage, "app"), root);
  if (process.argv.includes("--test") || process.argv.includes("--check")) {
    const cli = findMatchingNsh();
    execFileSync(cli.binary, ["check"], { cwd: entry, stdio: "inherit", windowsHide: true });
    if (process.argv.includes("--test")) {
      execFileSync(cli.binary, ["test", "."], { cwd: entry, stdio: "inherit", windowsHide: true });
    }
  } else {
    const code = await applyImportMapNonce(app.files);
    const shellCss = Buffer.concat([await readFile(join(root, "src/market-background.css")), await readFile(join(entry, "shell.css"))]);
    const tokens = await readFile(fileURLToPath(import.meta.resolve("@openbitfun/design-tokens/tokens.css")));
    const theme = await readFile(fileURLToPath(import.meta.resolve("@openbitfun/theme-openbitfun/themes.css")));
    const digest = createHash("sha256").update(app.html).update(code).update(shellCss).update(tokens).update(theme).digest("hex").slice(0, 12);
    const output = join(stage, "site");
    const destination = join(output, "assets", "nsh", digest);
    const publicUrl = `/miniapp/assets/nsh/${digest}/`;
    await cp(publicFiles, output, {
      recursive: true,
      filter: source => !/^(?:identity\.html|assets[\\/]nsh-account)$/u.test(relative(publicFiles, source)),
    });
    await cp(app.files, destination, {
      recursive: true,
      filter: source => !/^index\.html(?:\.(?:br|gz))?$/u.test(source.slice(app.files.length + 1)),
    });
    await Promise.all([
      writeFile(join(destination, "shell.css"), shellCss),
      writeFile(join(destination, "theme.css"), theme),
      writeFile(join(destination, "tokens.css"), tokens),
    ]);
    await writeFile(join(output, "index.html"), app.html
        .replace('<html lang="en">', '<html lang="en-US" data-openbitfun-design-system-root data-color-scheme="light">')
        .replace("<head>", '<head>\n<base href="' + publicUrl + '">')
        .replace(/<title>[^<]+<\/title>/u, '<title>OpenBitFun MiniApp Market</title>')
        .replace('id="nsh-app"', 'id="nsh-app" nonce="__OPENBITFUN_CSP_NONCE__"')
        .replace("</head>", [
          '<meta name="theme-color">',
          '<meta name="description" content="Single-purpose tools that open inside OpenBitFun, where the assistant can already see them. Every release is read by a human and locked to a hash.">',
          '<meta property="og:title" content="OpenBitFun MiniApp Market">',
          '<meta property="og:description" content="Open a tool inside OpenBitFun and ask about what is on screen. Reviewed source, hash-locked packages, permissions you approve.">',
          '<meta property="og:image" content="/miniapp/og.png">',
          '<meta name="twitter:card" content="summary_large_image">',
          '<link rel="icon" href="/miniapp/assets/openbitfun-favicon-16.png" type="image/png" sizes="16x16">',
          '<link rel="icon" href="/miniapp/assets/openbitfun-favicon-32.png" type="image/png" sizes="32x32">',
          '<link rel="apple-touch-icon" href="/miniapp/apple-touch-icon.png">',
          '<script src="/miniapp/theme-init.js"></script>',
          '<link rel="stylesheet" href="tokens.css">',
          '<link rel="stylesheet" href="theme.css">',
          '<link rel="stylesheet" href="shell.css">',
          "</head>",
        ].join("\n")));
    try {
      await rename(out, backup);
      keepBackup = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    try {
      await rename(output, out);
      keepBackup = false;
    } catch (error) {
      if (keepBackup) {
        await rename(backup, out);
        keepBackup = false;
      }
      throw error;
    }
  }
} finally {
  if (!keepBackup) await rm(stage, { recursive: true, force: true });
}

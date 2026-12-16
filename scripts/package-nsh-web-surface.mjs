import { execFile } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { ensureNsh, findMatchingNsh, NSH_VERSION } from "./ci/install-nsh.mjs";
import { webRuntimeEnv } from "./nsh-motion-runtime.mjs";

const run = promisify(execFile);

/** Stage an independent NSH browser surface and return its generated page shell. */
export async function packageNshWebSurface(entry, stage, cwd) {
  if (!findMatchingNsh()) await ensureNsh();
  const cli = findMatchingNsh();
  if (!cli) throw new Error(`NSH ${NSH_VERSION} is required to package the browser frontend`);
  const output = await run(cli.binary, ["package", "--target", "web", entry, "--out", stage], {
    cwd, env: webRuntimeEnv(process.env, false), windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  if (output.stderr) process.stderr.write(output.stderr);
  const directories = (await readdir(stage, { withFileTypes: true })).filter(entry => entry.isDirectory());
  if (directories.length !== 1) throw new Error("Expected one packaged NSH browser surface");
  const files = join(stage, directories[0].name);
  const html = await readFile(join(files, "index.html"), "utf8");
  if (!html.includes('id="nsh-app"')) throw new Error("NSH package is missing its app manifest");
  return { files, html };
}

/** Let the runtime-generated import map inherit the nonce from the app manifest. */
export async function applyImportMapNonce(root) {
  const folders = (await readdir(root)).filter(name => /^browser\.[a-f0-9]+$/u.test(name));
  if (folders.length !== 1) throw new Error("Expected one NSH browser realm");
  const runtime = join(root, folders[0], "runtime.js");
  const original = await readFile(runtime, "utf8");
  const target = /(\b([\w$]+)\.type=`importmap`,)(\2\.textContent=)/gu;
  if ([...original.matchAll(target)].length !== 1) throw new Error("NSH browser import map changed");
  const code = original.replace(target, (_, type, element, content) =>
    type + element + '.nonce=document.getElementById("nsh-app")?.nonce??"",' + content);
  await Promise.all([
    writeFile(runtime, code),
    writeFile(runtime + ".br", brotliCompressSync(code)),
    writeFile(runtime + ".gz", gzipSync(code)),
  ]);
  return code;
}

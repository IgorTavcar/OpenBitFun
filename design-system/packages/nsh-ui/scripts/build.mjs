import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { verifyCatalog, nshBinary, root, run } from "./support.mjs";

const catalog = await verifyCatalog();
run(process.execPath, ["scripts/prepare-artwork.mjs", "--check"]);
const nsh = await nshBinary();
run(nsh, ["check"]);

// Keep TSX available to consuming NSH applications. Copy only the framework-neutral
// artwork and geometry this package references, with imports inside the distribution.
const output = path.join(root, "dist");
const distribution = path.join(output, "package");
const source = path.join(root, "src");
const legacyAssets = path.resolve(root, "../ui/src");
const sharedFiles = new Set();
const entries = await readdir(source, { recursive: true, withFileTypes: true });

for (const entry of entries.filter(file => file.isFile())) {
  const input = path.join(entry.parentPath, entry.name);
  const relative = path.relative(source, input);
  const target = path.join(distribution, "src", relative);
  await mkdir(path.dirname(target), { recursive: true });
  if (!/\.tsx?$/u.test(entry.name)) {
    await copyFile(input, target);
    continue;
  }
  const code = (await readFile(input, "utf8")).replace(/"\.\.\/\.\.\/ui\/src\/([^"?]+)(\?[^"\n]+)?"/gu, (_, file, query = "") => {
    sharedFiles.add(path.extname(file) ? file : `${file}.ts`);
    const depth = relative.split(path.sep).length - 1;
    return `"${depth ? "../".repeat(depth) : "./"}shared/${file}${query}"`;
  });
  await writeFile(target, code);
}

for (const file of sharedFiles) {
  const input = path.resolve(legacyAssets, file);
  if (!input.startsWith(`${legacyAssets}${path.sep}`)) throw new Error(`Invalid NSH library asset ${file}`);
  const destination = path.join(distribution, "src", "shared", file);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(input, destination);
}

const { name, version, type, exports } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
await writeFile(path.join(distribution, "package.json"), `${JSON.stringify({ name, version, private: true, type, exports }, null, 2)}\n`);
await writeFile(path.join(distribution, "catalog.json"), `${JSON.stringify(catalog, null, 2)}\n`);

// Compile the catalog from the portable package, including any export resolved only
// by a preview. This is the same consumer import boundary a downstream app can use.
const consumer = path.join(output, "catalog");
await mkdir(consumer, { recursive: true });
await copyFile(path.join(root, "nsh.json"), path.join(consumer, "nsh.json"));
await copyFile(path.join(root, "App.tsx"), path.join(consumer, "App.tsx"));
await mkdir(path.join(consumer, ".nsh"), { recursive: true });
await mkdir(path.join(distribution, "artwork"), { recursive: true });
for (const file of ["openbitfun-app-mark.png", "openbitfun-app-icon-256.png"]) {
  await copyFile(path.join(root, ".nsh", file), path.join(consumer, ".nsh", file));
  await copyFile(path.join(root, ".nsh", file), path.join(distribution, "artwork", file));
}
await mkdir(path.join(consumer, "preview"), { recursive: true });
const preview = await readdir(path.join(root, "preview"));
await copyFile(path.resolve(root, "../design-tokens/dist/tokens.json"), path.join(consumer, "preview", "tokens.json"));
await copyFile(path.resolve(root, "../theme-openbitfun/dist/theme-data.json"), path.join(consumer, "preview", "theme-data.json"));
for (const file of preview.filter(name => /\.tsx?$/u.test(name))) {
  const body = await readFile(path.join(root, "preview", file), "utf8");
  await writeFile(path.join(consumer, "preview", file), body.replaceAll('"../src/', '"../../package/src/')
    .replace('"../../design-tokens/dist/tokens.json"', '"./tokens.json"')
    .replace('"../../theme-openbitfun/dist/theme-data.json"', '"./theme-data.json"'));
}
run(nsh, ["build", consumer, "--release", "--out", path.join(output, "preview")]);
console.log(`Built ${catalog.length} NSH components with a native catalog preview.`);

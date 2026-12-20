import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ensureNsh, findMatchingNsh, NSH_VERSION } from "../../../../scripts/ci/install-nsh.mjs";
import { componentRegistry as catalog } from "../src/catalog.mjs";

export const root = path.resolve(import.meta.dirname, "..");

export async function verifyCatalog() {
  const source = await readFile(path.join(root, "src/registry.ts"), "utf8");
  const registry = source.match(/export const componentRegistry = \{\s*([\s\S]*?)\n\} as const;/u);
  if (!registry) throw new Error("Missing NSH component registry.");
  const entries = [];
  const seen = new Set();
  let category;
  for (const line of registry[1].split("\n")) {
    const group = line.trim().match(/^\/\/ ([a-z-]+)$/u);
    if (group) {
      category = group[1];
      continue;
    }
    if (!line.trim()) continue;
    const entry = line.trim().match(/^(\w+): ui\.(\w+),$/u);
    if (!category || !entry || entry[1] !== entry[2] || seen.has(entry[1])) {
      throw new Error(`Invalid NSH registry entry: ${line.trim()}`);
    }
    const name = entry[1];
    seen.add(name);
    entries.push({ name, category });
  }
  if (!entries.length) throw new Error("The NSH component registry is empty.");
  const documented = new Map(catalog.map(entry => [entry.name, entry]));
  if (documented.size !== entries.length || documented.size !== catalog.length
    || entries.some(({ name, category }) => documented.get(name)?.category !== category)) {
    throw new Error("The native component descriptors must cover every registered NSH component in its category.");
  }
  return entries.map(({ name }) => documented.get(name));
}

export async function nshBinary() {
  if (!findMatchingNsh()) await ensureNsh();
  const cli = findMatchingNsh();
  if (!cli) throw new Error(`NSH ${NSH_VERSION} is required to validate the component library.`);
  return cli.binary;
}

export function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readNativeArtwork, vectorArtwork } from "../../../apps/design-lab/vite/native-artwork.mjs";
import { writeNativeAsset } from "../../../apps/design-lab/vite/native-asset.mjs";

const assets = path.resolve(import.meta.dirname, "../src/assets");
const brand = path.resolve(import.meta.dirname, "../../ui/src/brand");
const preview = path.resolve(import.meta.dirname, "../.nsh");
const check = process.argv.includes("--check");
const loadingMark = vectorArtwork(await readFile(path.join(brand, "assets/openbitfun-loading-mark.svg"), "utf8"));
await mkdir(assets, { recursive: true });
for (const [name, data] of Object.entries({ "brand-artwork": await readNativeArtwork(brand), "loading-mark": loadingMark })) {
  const destination = path.join(assets, `${name}.json`);
  const serialized = `${JSON.stringify(data)}\n`;
  if (!check) await writeNativeAsset(destination, serialized);
  else if ((await readFile(destination, "utf8")).replaceAll("\r\n", "\n") !== serialized) {
    throw new Error(`Run generate:artwork after updating ${name}.`);
  }
}

await mkdir(preview, { recursive: true });
for (const file of ["openbitfun-app-mark.png", "openbitfun-app-icon-256.png"]) {
  await writeNativeAsset(path.join(preview, file), await readFile(path.join(brand, "assets", file)));
}

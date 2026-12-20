import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { writeNativeAsset } from "./native-asset.mjs";

export const labBrandDirectory = lab => path.resolve(lab, "../../packages/ui/src/brand");

function attributes(raw) {
  return Object.fromEntries(Array.from(raw.matchAll(/([\w-]+)="([^"]*)"/gu), ([, name, value]) => [name, value]));
}

// The canonical avatar and hatch files use only these vector primitives. Preserve their paint
// and view box, and fail the build if the authoring format gains an unsupported primitive.
export function vectorArtwork(svg) {
  const stack = [];
  let root;
  for (const [tag, name, raw] of svg.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gu, "").matchAll(/<\/?([\w-]+)\b([^>]*)>/gu)) {
    if (tag.startsWith("</")) {
      if (stack.pop()?.kind !== name) throw new Error(`Mismatched artwork group ${name}`);
      continue;
    }
    if (!["svg", "g", "path", "rect", "ellipse", "circle"].includes(name)) throw new Error(`Unsupported artwork element ${name}`);
    const node = { kind: name, attributes: attributes(raw), children: [] };
    if (name === "svg") root = node;
    else stack.at(-1)?.children.push(node);
    if (!tag.endsWith("/>")) stack.push(node);
  }
  if (!root || stack.length || !root.attributes.viewBox) throw new Error("Invalid Design Lab artwork");
  return { box: root.attributes.viewBox.split(/\s+/u).map(Number), nodes: root.children };
}

export async function readNativeArtwork(brand) {
  const avatars = path.join(brand, "assets", "subagent-avatars");
  const files = (await readdir(avatars)).filter(file => /^robot-\d{2}\.svg$/u.test(file)).sort();
  const artworks = await Promise.all(files.map(async file => ({
    id: file.slice(0, -4), ...vectorArtwork(await readFile(path.join(avatars, file), "utf8")),
  })));
  const egg = vectorArtwork(await readFile(path.join(brand, "assets", "subagent-egg.svg"), "utf8"));
  const logo = vectorArtwork(await readFile(path.join(brand, "assets", "openbitfun-mark.svg"), "utf8"));
  return { artworks, egg, logo };
}

export async function stageNativeArtwork(lab, output) {
  const brand = labBrandDirectory(lab);
  const artwork = await readNativeArtwork(brand);
  const sourceFiles = {
    "subagentMotion.ts": path.join(brand, "subagent", "subagentMotion.ts"),
    "subagentHatchClips.ts": path.join(brand, "subagent", "subagentHatchClips.ts"),
    "brandFlowGeometry.ts": path.join(brand, "brandFlowGeometry.ts"),
    "voiceLogoGeometry.ts": path.join(brand, "VoiceParticleLogo", "voiceLogoGeometry.ts"),
    "lab-icon.png": path.resolve(lab, "../../../assets/brand/exports/openbitfun-app-icon-512.png"),
    "lab-wordmark.png": path.resolve(lab, "../../../png/openbitfun-wordmark.png"),
  };
  await Promise.all([
    writeNativeAsset(path.join(output, "brand-artwork.json"), JSON.stringify(artwork)),
    ...Object.entries(sourceFiles).map(async ([file, source]) => writeNativeAsset(path.join(output, file), await readFile(source))),
  ]);
}

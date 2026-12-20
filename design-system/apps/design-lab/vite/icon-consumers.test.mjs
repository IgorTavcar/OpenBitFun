import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Lab navigation, theme resources and export actions consume the shared icon catalog", async () => {
  const source = relative => readFile(new URL(`../src/${relative}`, import.meta.url), "utf8");
  const app = await source("../native/App.tsx");
  assert.match(app, /<PrimaryNav/);
  assert.match(app, /paths=\{icons.settings\}/);
  assert.match(await source("labSearch.ts"), /icon: "palette"/);
  assert.doesNotMatch(app, /\b(?:Palette|Settings2)\b/);
  const documentation = await source("documentation.ts");
  assert.match(documentation, /icon: "palette"/);
  const native = await source("../native/Documentation.tsx");
  assert.match(native, /import \{[^}]*Glyph[^}]*\} from "@openbitfun\/nsh-ui"/);
  assert.match(native, /guideSnippet, guideSteps, resources/);
  assert.match(native, /<TileIcon icon=\{item\(\)\.icon\}/);
  assert.match(native, /<TileIcon icon=\{step\(\)\.icon\}/);
  assert.match(await source("../native/Overview.tsx"), /<GuideBody/);
  const workbench = await source("../native/TokenWorkbench.tsx");
  assert.match(workbench, /<Glyph[^>]*paths=\{downloadGlyph\}/);
  assert.doesNotMatch(workbench, /\bDownload\b/);
});

test("the website has three primary destinations and a unified public catalog", async () => {
  const source = relative => readFile(new URL(`../src/${relative}`, import.meta.url), "utf8");
  const [app, navigation, catalog, index, directory] = await Promise.all([source("../native/App.tsx"), source("../native/Navigation.tsx"), source("../native/CatalogReference.tsx"), source("../native/ComponentIndex.tsx"), source("labRouting.ts")]);
  const primary = navigation.split("export function PrimaryNav")[1].split("const isBrandPage")[0];
  assert.deepEqual([...primary.matchAll(/hash="#([^"]+)"/g)].map(match => match[1]), ["components", "foundations", "brand"]);
  assert.match(app, /<CatalogReference meta=\{component\(\)\}/);
  assert.match(directory, /slug === "mobile"[\s\S]*slug === "flow-chat"[\s\S]*componentRegistry\.find/);
  assert.match(index, /componentRegistry\.filter/);
  assert.match(index, /<List/);
  assert.match(catalog, /<MobileReference/);
  assert.match(catalog, /<FlowReference/);
  assert.doesNotMatch(app, /expandedComponentGroups|lab-standard-component-links/);
});

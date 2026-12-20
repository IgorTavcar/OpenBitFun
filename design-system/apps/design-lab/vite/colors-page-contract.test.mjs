import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const appSource = new URL("../native/App.tsx", import.meta.url);
const colorsSource = new URL("../native/Colors.tsx", import.meta.url);

test("Colors is an independent Design Lab route backed by generated theme data", async () => {
  const [app, colors, data] = await Promise.all([
    readFile(appSource, "utf8"),
    readFile(colorsSource, "utf8"),
    readFile(new URL("../src/colorReference.ts", import.meta.url), "utf8"),
  ]);

  assert.match(app, /page\(\) === "colors"/);
  assert.match(app, /<Colors\b/);
  assert.match(data, /themeTokenCatalog/);
  assert.match(colors, /referenceColorScales/);
  assert.doesNotMatch(data, /const\s+semanticColorTokens\s*=\s*\[/);
});

test("semantic color table compares all four published theme modes", async () => {
  const colors = await readFile(colorsSource, "utf8");

  assert.match(colors, /const modes = \["light", "dark", "highContrastLight", "highContrastDark"\]/);
  assert.match(colors, /<ColorValue value=\{row\(\)\.color\.values\[mode\(\)\]\}/);
});

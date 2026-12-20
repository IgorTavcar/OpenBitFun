import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { tokenCatalog } from "@openbitfun/design-tokens";
import { themeTokenCatalog } from "@openbitfun/theme-openbitfun";

test("every Lab stylesheet consumes published tokens and has no empty selectors", async () => {
  const root = new URL("../src/", import.meta.url);
  const tokens = new Set([...tokenCatalog, ...themeTokenCatalog].map(token => token.cssVariable));
  const files = (await readdir(root, { recursive: true })).filter(file => file.endsWith(".css"));
  for (const file of files) {
    const source = await readFile(new URL(file.replaceAll("\\", "/"), root), "utf8");
    assert.doesNotMatch(source, /^\s*\{/m, `${file} contains a rule without a selector`);
    assert.doesNotMatch(source, /\.lab-(?:shell|topbar|sidebar|search|settings)\b/);
    assert.doesNotMatch(source, /\.token-tools select|\.token-action-row button|\.component-code-heading button|\.component-inspector-select select/);
    for (const [, variable] of source.matchAll(/var\((--openbitfun-[a-z0-9-]+)/g)) {
      assert.ok(tokens.has(variable), `${file} references unpublished token ${variable}`);
    }
  }
});

test("site controls use public components without a second native-control skin", async () => {
  const root = new URL("../src/", import.meta.url);
  const app = await readFile(new URL("../native/App.tsx", root), "utf8");
  const dialogs = await readFile(new URL("../native/Dialogs.tsx", root), "utf8");
  for (const [source, names] of [[app, ["IconButton", "SearchDialog", "SettingsDialog", "NavigationSheet"]], [dialogs, ["Modal", "Field", "Select", "Button"]]]) {
    for (const name of names) assert.ok(source.includes(`<${name}`), `Site shell must consume ${name}`);
  }
  for (const file of ["../native/Foundations.tsx", "../native/Colors.tsx", "../native/App.tsx", "../native/Documentation.tsx", "../native/Dialogs.tsx"]) {
    const source = await readFile(new URL(file, root), "utf8");
    assert.doesNotMatch(source, /<(?:button|input|select)\b/, `${file} reimplements a public control`);
  }
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = path => readFile(new URL(path, import.meta.url), "utf8");

test("Patterns is a searchable NSH route with all seven recipes", async () => {
  const [route, app, search, page] = await Promise.all([
    read("../src/labRouting.ts"), read("../native/App.tsx"), read("../src/labSearch.ts"), read("../native/Patterns.tsx"),
  ]);
  assert.match(route, /page === "patterns"/);
  assert.match(app, /page\(\) === "patterns"[\s\S]*?<Patterns t=/);
  assert.match(search, /search\.patternsDetail/);
  assert.match(search, /nav\.patterns/);
  for (const name of ["SettingsPattern", "NavigationPattern", "SearchPattern", "DevicePattern",
    "ProviderConfiguration", "SceneToolbar", "NestedMenu"]) assert.match(page, new RegExp("<" + name + "\\b"));
  assert.match(page, /accessibilityElementsHidden=\{id\(\) !== pattern\(\)\}/);
});

test("Provider, workspace and menu recipes use shared native controls and update local previews only", async () => {
  const [patterns, forms, menus] = await Promise.all([
    read("../native/Patterns.tsx"), read("../native/PatternConfiguration.tsx"), read("../../../packages/nsh-ui/src/menu.tsx"),
  ]);
  assert.match(patterns, /<TabGroup\b/);
  assert.match(patterns, /<MenuSurface\b[^>]*\bcontext[ />]/);
  assert.match(patterns, /checked: pinned\(\)/);
  assert.match(patterns, /disabled: true/);
  assert.match(menus, /<ContextMenu\b/);
  assert.match(menus, /<Submenu\b/);
  assert.match(forms, /function WorkspaceConfiguration\(/);
  for (const name of ["Modal", "SelectionPopover", "Select", "Disclosure", "NumberInput", "Field"]) assert.match(forms, new RegExp("<" + name + "\\b"));
  assert.match(forms, /flexDirection: stacked\(\) \? "column" : "row"/);
  assert.doesNotMatch(patterns + forms, /from ["']react|FlowChat|ChatComposer|fetch\(/);
});

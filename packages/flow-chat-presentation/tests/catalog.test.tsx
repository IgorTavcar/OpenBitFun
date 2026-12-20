import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { componentRegistry } from '@openbitfun/ui/registry';
import { compatibilityToolPresentationOwners, dedicatedToolNames, genericToolNames, productOwnedToolNames, toolPresentationRegistry, toolsForComponent } from '../src/registry';
import { execScenarios } from '../src/scenarios';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

it('the catalog matches its owners, public exports and recorded command scenarios', () => {
  const standard = Object.entries(toolPresentationRegistry).filter(([, entry]) => entry.owner === 'standard');
  const compatibility = Object.entries(compatibilityToolPresentationOwners);
  expect(compatibility.map(([name]) => name).filter(name => dedicatedToolNames.has(name))).toEqual([]);
  expect([...dedicatedToolNames].sort()).toEqual([...standard.map(([name]) => name), ...productOwnedToolNames].sort());
  const published = new Set(componentRegistry.map(({ name }) => name));
  for (const entry of Object.values(toolPresentationRegistry)) {
    if (entry.component) expect(published.has(entry.component)).toBe(true);
  }
  expect([...new Set(execScenarios.map(({ toolName }) => toolName))].sort()).toEqual(toolsForComponent('CommandToolCard').sort());
});

it('every built-in backend tool has a current, compatibility, generic or deferred gateway presentation', () => {
  const backend = read('../../../src/crates/assembly/core/src/agentic/tools/product_runtime/materialization.rs');
  const registry = backend.match(/const PRODUCT_TOOL_REGISTRATION_ORDER:[\s\S]*?= &\[([\s\S]*?)\];/);
  expect(registry).not.toBeNull();
  const names = [...registry![1].matchAll(/"([^\"]+)"/g)].map(match => match[1]);
  expect(names.length).toBeGreaterThan(50);
  const compatibilityNames = new Set(Object.keys(compatibilityToolPresentationOwners));
  expect([...genericToolNames].filter(name => dedicatedToolNames.has(name) || compatibilityNames.has(name))).toEqual([]);
  expect(names.filter(name => !dedicatedToolNames.has(name) && !compatibilityNames.has(name)).sort())
    .toEqual([...genericToolNames, 'CallDeferredTool'].sort());
});

it('the private presentation layer has no application, store or transport dependency', () => {
  for (const path of ['exec/ExecProcessPresentation.tsx', 'exec/model.ts', 'thinking.ts', 'explore.ts', 'terminal/TerminalOutputRenderer.tsx', 'registry.ts']) {
    expect(read(`../src/${path}`)).not.toMatch(/from\s+['"](?:@\/|.*src\/(?:apps|nsh-ui)\/|.*tauri|zustand)/);
  }
  expect(read('../src/terminal/LazyTerminalOutputRenderer.tsx')).toContain("import('./TerminalOutputRenderer')");
});

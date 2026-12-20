import { expect, open, test } from "nsh/test";
import catalog from "../../../docs/interactive-capabilities/capabilities.json";
import { normalizePlaybookCatalog } from "../playbook-data.js";
import type { Entry, Route } from "./model";

const root: Route = { id: "", kind: null, query: "", group: "all", focus: "", hash: "" };

function fixture(route: Route = root) {
  const visited: string[] = [];
  const copies: string[] = [];
  const filters: Record<string, unknown>[] = [];
  const preferences: Record<string, unknown>[] = [];
  const handlers = {
    "playbook.load": () => ({
      catalog, route, language: "en", theme: "system", sidebar: 0,
    }),
    "playbook.appearance": (value: Record<string, unknown>) => { preferences.push(value); return null; },
    "playbook.filter": (value: Record<string, unknown>) => { filters.push(value); return null; },
    "playbook.sidebar": () => null,
    "playbook.section": () => null,
    "playbook.navigate": ({ href }: { href: string }) => { visited.push(href); return null; },
    "playbook.copy": ({ text }: { text: string }) => { copies.push(text); return null; },
  };
  return { handlers, visited, copies, filters, preferences };
}

test("directory search, filters and appearance keep one mounted page", async () => {
  const host = fixture();
  const app = await open("./App.tsx", { width: 1440, height: 900, host: { handlers: host.handlers } });
  await app.waitFor("id:capability-search");
  expect(app.shows(`text:Showing ${catalog.counts.userFacing} guides`)).toBe(true);
  await app.type("id:capability-search", "terminal");
  await app.waitUntil(() => host.filters.at(-1)?.q === "terminal");
  expect(app.value("id:capability-search")).toBe("terminal");
  expect(app.shows("text:Integrated terminal & shell collaboration")).toBe(true);
  await app.press("label:Clear search");
  await app.waitUntil(() => host.filters.at(-1)?.q === "");
  await app.press("label:Settings");
  await app.waitUntil(() => host.filters.at(-1)?.kind === "setting");
  expect(app.shows(`text:Showing ${catalog.counts.settings} guides`)).toBe(true);
  await app.press("label:Dark");
  await app.waitUntil(() => host.preferences.at(-1)?.scheme === "dark");
  await app.press("label:切换到中文");
  await app.waitUntil(() => host.preferences.at(-1)?.language === "zh");
  expect(app.shows("id:capability-search")).toBe(true);
});

test("quick jump follows the selected result and mobile contents reaches home", async () => {
  const host = fixture();
  const app = await open("./App.tsx", { width: 390, height: 844, host: { handlers: host.handlers } });
  await app.waitFor("id:quick-jump-trigger");
  await app.press("id:quick-jump-trigger");
  await app.waitFor("id:quick-jump-input");
  await app.keyboard.press("escape");
  await app.waitFor("id:quick-jump-input", { state: "gone" });
  await app.press("id:quick-jump-trigger");
  await app.waitFor("id:quick-jump-input");
  await app.type("id:quick-jump-input", "terminal");
  await app.submit("id:quick-jump-input");
  await app.waitUntil(() => host.visited.length === 1);
  expect(host.visited[0].startsWith("/capabilities/feature.terminal/")).toBe(true);
  await app.waitFor("id:quick-jump-input", { state: "gone" });
  await app.press("id:sidebar-toggle");
  await app.waitFor("id:sidebar-search");
  await app.press("text:Home & Overview");
  await app.waitUntil(() => host.visited.at(-1) === "/");
});

test("guide opens a documented item and copies its real capability prompt", async () => {
  const entries = normalizePlaybookCatalog(catalog).capabilities as (Entry & { agentExamplesEn: string[] })[];
  const entry = entries.find(entry => entry.id === "feature.terminal")!;
  const item = entry.items[0];
  const host = fixture({ ...root, id: entry.id, focus: item.id, hash: `item-${item.id}` });
  const app = await open("./App.tsx", { width: 1440, height: 900, host: { handlers: host.handlers } });
  await app.waitFor(`id:item-${item.id}`);
  await app.press("id:copy-entry-prompt");
  await app.waitUntil(() => host.copies.length === 1);
  expect(host.copies[0]).toBe(entry.agentExamplesEn[0]);
  await app.waitFor("text:Copied ✓");
});

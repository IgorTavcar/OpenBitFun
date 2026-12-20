import { computed, host, signal } from "nsh";
import { normalizePlaybookCatalog, resolveAdjacentCapabilities, resolveRelatedCapabilities } from "../playbook-data.js";
import { matchingItems, scoreCapability } from "../search.js";
import { numberFormatterAtLocale } from "../../../src/shared/i18n/formatNumber";

export type Language = "zh" | "en";
export type Scheme = "system" | "light" | "dark";
export type Kind = "feature" | "setting";
export type Filter = "all" | Kind;
type Localized = Readonly<Record<string, unknown>>;

export interface Item extends Localized {
  id: string;
  control: { kind: "direct" | "delegate" | "open" | "unsupported" };
}

export interface Schema {
  type?: string;
  enum?: (string | number | boolean | null)[];
  minimum?: number;
  maximum?: number;
}

export interface Entry extends Localized {
  id: string;
  kind: Kind;
  items: Item[];
  directoryGroupId: string;
  categoryId: string;
  order: number;
  shortcut?: string;
  options?: (Localized & { valueSchema?: Schema })[];
  operations?: Localized[];
}

export interface Group extends Localized {
  id: string;
  kind: Kind;
}

interface Catalog {
  capabilities: Entry[];
  categories: Record<string, Group>;
  counts: { features: number; settings: number; userFacing: number; documentedItems: number };
  playbook: {
    hero: Localized;
    gettingStarted: (Localized & { id: string; step: number; capabilityId: string })[];
    scenarios: (Localized & { id: string; capabilityIds: string[] })[];
    directoryGroups: Group[];
    groupById: Record<string, Group>;
  };
}

export interface Route {
  id: string;
  kind: Filter | null;
  query: string;
  group: string;
  focus: string;
  hash: string;
}

export interface Boot {
  catalog: unknown;
  route: Route;
  language: Language;
  theme: Scheme;
  sidebar: number;
}

export function normal(value: string) {
  return value.trim().toLocaleLowerCase();
}

export function guideUrl(entry: { id: string }, item?: string) {
  const base = `/capabilities/${encodeURIComponent(entry.id)}/`;
  return item ? `${base}?focus=${encodeURIComponent(item)}#item-${encodeURIComponent(item)}` : base;
}

export function openGuide(href: string) {
  void host.call("playbook.navigate", { href });
}

export function createPlaybook(boot: Boot) {
  const catalog = normalizePlaybookCatalog(boot.catalog) as Catalog;
  const language = signal(boot.language);
  const scheme = signal(boot.theme);
  const route = signal(boot.route);
  const query = signal(boot.route.query);
  const filter = signal<Filter>(boot.route.kind === "feature" || boot.route.kind === "setting" ? boot.route.kind : "all");
  const group = signal(boot.route.group);
  const sidebarOpen = signal(false);
  const jumpOpen = signal(false);
  const byId = new Map(catalog.capabilities.map(entry => [entry.id, entry]));
  const current = computed(() => byId.get(route().id));
  const translate = (zh: string, en: string) => language() === "zh" ? zh : en;
  const formatter = computed(() => numberFormatterAtLocale(translate("zh-CN", "en-US")));
  const count = (value: number) => formatter()(value);
  const field = (entry: Localized | undefined, name: string) => entry?.[`${name}${translate("Zh", "En")}`];
  const local = (entry: Localized | undefined, name: string) => {
    const value = field(entry, name);
    return typeof value === "string" ? value : "";
  };
  const lines = (entry: Localized, name: string) => {
    const value = field(entry, name);
    return Array.isArray(value) ? value.filter((line): line is string => typeof line === "string") : [];
  };
  const kindLabel = (kind: Kind) => kind === "feature" ? translate("功能指南", "Feature") : translate("设置参考", "Setting");
  const kindHeading = (kind: Kind) => kind === "feature" ? translate("功能指南", "Feature Guides") : translate("设置参考", "Settings Reference");
  const groupOf = (entry: Entry) => catalog.playbook.groupById[entry.directoryGroupId] ?? catalog.categories[entry.categoryId];
  const groups = computed(() => catalog.playbook.directoryGroups.filter(item => filter() === "all" || item.kind === filter()));
  const activeGroup = () => groups().some(item => item.id === group()) ? group() : "all";
  const visible = computed(() => catalog.capabilities
    .map((entry, index) => ({ entry, index, rank: scoreCapability(entry, query()) }))
    .filter(({ entry, rank }) => rank > 0 && (filter() === "all" || entry.kind === filter()) &&
      (activeGroup() === "all" || entry.directoryGroupId === activeGroup()))
    .sort((a, b) => (normal(query()) ? b.rank - a.rank : 0) || a.index - b.index)
    .map(({ entry }) => entry));
  const matchItems = (entry: Entry, value: string): Item[] => matchingItems(entry, value);
  const filtered = () => !!normal(query()) || filter() !== "all" || activeGroup() !== "all";
  const groupEntries = (id: string, entries = catalog.capabilities) => entries.filter(entry => entry.directoryGroupId === id);

  function applyRoute(value: Route) {
    route.set(value);
    filter.set(value.kind === "feature" || value.kind === "setting" ? value.kind : "all");
    query.set(value.query);
    group.set(value.group);
  }

  function setFilter(changes: { query?: string; kind?: Filter; group?: string }, push = true) {
    if (changes.kind !== undefined) {
      filter.set(changes.kind);
      group.set("all");
    }
    if (changes.query !== undefined) query.set(changes.query);
    if (changes.group !== undefined) group.set(changes.group);
    void host.call("playbook.filter", { q: query(), kind: filter(), group: activeGroup(), push });
  }

  function jumpResults(value: string): { entry: Entry; item?: Item }[] {
    const needle = value.trim();
    if (!needle) return catalog.capabilities.slice(0, 8).map(entry => ({ entry, item: undefined }));
    return catalog.capabilities
      .map(entry => ({ entry, rank: scoreCapability(entry, needle) }))
      .filter(row => row.rank > 0)
      .sort((a, b) => b.rank - a.rank || a.entry.order - b.entry.order)
      .slice(0, 12)
      .map(({ entry }) => ({ entry, item: matchItems(entry, needle)[0] }));
  }

  return {
    language, scheme, route, query, filter, activeGroup, visible, current, sidebarOpen, jumpOpen,
    byId, catalog, translate, count, local, lines, kindLabel, kindHeading, groupOf, groups, groupEntries,
    filtered, matchItems, applyRoute, setFilter, jumpResults,
    related: (entry: Entry): Entry[] => resolveRelatedCapabilities(catalog, entry, 4),
    adjacent: (id: string): { previous?: Entry; next?: Entry } => resolveAdjacentCapabilities(catalog, id),
  };
}

export type Playbook = ReturnType<typeof createPlaybook>;

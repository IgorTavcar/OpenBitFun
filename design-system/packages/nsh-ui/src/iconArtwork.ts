import iconCatalog from "./assets/icon-catalog.json";
import { workspaceIconPaths } from "./workspaceIconPaths";

const { glyphs: catalog, strokeWidth: defaultStroke } = iconCatalog;
type CatalogName = keyof typeof catalog;

const aliases = {
  Minimal: "minimal",
  Standard: "standard",
  Ultimate: "ultimate",
  Creative: "creative",
  bot: "agent",
  chat: "message-square",
  check: "check-line",
  close: "xmark",
  command: "command-mac",
  copy: "duplicate",
  "git-commit": "commit",
  "message-circle": "session",
  monitor: "device-mac",
  "panel-left": "sidebar-left",
  "panel-right": "sidebar-right",
  sidebar: "sidebar-left",
  sliders: "settings",
  sparkles: "spark",
  "terminal-square": "square-terminal",
  trash: "delete",
} as const satisfies Record<string, CatalogName>;

export type LibraryIconName = CatalogName | keyof typeof aliases | keyof typeof workspaceIconPaths;
export const iconNames: readonly LibraryIconName[] = Array.from(
  new Set([...(Object.keys(catalog) as CatalogName[]), ...(Object.keys(workspaceIconPaths) as (keyof typeof workspaceIconPaths)[])]),
).sort();

function canonicalName(name: string): string {
  if (Object.hasOwn(workspaceIconPaths, name)) return name;
  return Object.hasOwn(aliases, name) ? aliases[name as keyof typeof aliases] : name;
}

export function isLibraryIconName(value: unknown): value is LibraryIconName {
  return typeof value === "string" && (Object.hasOwn(aliases, value) || Object.hasOwn(catalog, value)
    || Object.hasOwn(workspaceIconPaths, value));
}

export function nativeIconPaths(name: string | undefined): readonly string[] | undefined {
  if (!name) return;
  const canonical = canonicalName(name);
  return Object.hasOwn(workspaceIconPaths, canonical)
    ? workspaceIconPaths[canonical as keyof typeof workspaceIconPaths]
    : undefined;
}

export function iconStrokeWidth(size: number): number {
  return size <= 14 ? 1.8 : size <= 18 ? 1.65 : defaultStroke;
}

export function iconSvgMarkup(name: string, strokeWidth = defaultStroke): string | undefined {
  const canonical = canonicalName(name);
  const width = Number.isFinite(strokeWidth) && strokeWidth > 0 ? strokeWidth : defaultStroke;
  const paths = nativeIconPaths(name);
  if (paths) {
    const shapes = paths.map(path => `<path d="${path}"/>`).join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${shapes}</svg>`;
  }
  if (Object.hasOwn(catalog, canonical)) {
    const svg = catalog[canonical as CatalogName];
    return width === defaultStroke ? svg : svg.replace(`stroke-width="${defaultStroke}"`, `stroke-width="${width}"`);
  }
}

const sources = new Map<string, string>();

export function iconSource(name: string | undefined, width?: number, filled = false): string | undefined {
  if (!name) return;
  const key = `${canonicalName(name)}:${width ?? defaultStroke}:${filled}`;
  const previous = sources.get(key);
  if (previous) return previous;
  const svg = iconSvgMarkup(name, width);
  if (!svg) return;
  const image = filled ? svg.replace('fill="none"', 'fill="currentColor"') : svg;
  const url = `data:image/svg+xml,${encodeURIComponent(image)}`;
  sources.set(key, url);
  return url;
}

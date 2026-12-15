// Built-in top-level entries that can be pinned above the left sidebar's divider.
//
// Persistence keeps only stable owner-namespaced IDs (`builtin.*`), never labels,
// icons or callbacks. Active highlighting prefers exact destinations (e.g. a pinned
// `builtin.skills` entry) over the broader `builtin.library` container so at most
// one pinned entry highlights at a time.

import type { MessageKey } from "./locales/en-US";
import { spacesView } from "./miniAppMarketStore";
import { skillsTab } from "./skillsCatalogStore";
import { closeSpacePage } from "./spaceViewStore";
import { navigateScene, openLibrary, type LibraryTab, type SceneId } from "./state";
import type { IconName } from "./ui/icons";

/** Keep the same category icon in shortcuts, workbench tabs and the Library itself. */
export const LIBRARY_TAB_ICONS: Record<LibraryTab, IconName> = {
  assistants: "agent",
  agents: "cpu",
  skills: "sparkles",
  spaces: "layout-grid",
};

export interface SidebarNavActiveContext {
  scene: SceneId;
  libraryTab: LibraryTab;
  spaceShortcutActive: boolean;
}

export interface SidebarNavEntry {
  /** Stable owner-namespaced ID persisted in config and local storage. */
  readonly id: string;
  readonly labelKey: MessageKey;
  readonly icon: IconName;
  /** Stable accessibility label used by automation and tests. */
  readonly accessibilityLabel: string;
  /** Higher specificity wins when multiple pinned items match the current route. */
  readonly specificity: number;
  readonly isActive: (context: SidebarNavActiveContext) => boolean;
  readonly open: (context: { spaceShortcutActive: boolean }) => void;
}

function openLibrarySection(tab: LibraryTab, spaceShortcutActive: boolean, beforeOpen?: () => void): void {
  if (spaceShortcutActive) closeSpacePage();
  beforeOpen?.();
  openLibrary(tab);
}

/** Ordered catalog of all built-in entries offered in Appearance › Left sidebar. */
export const SIDEBAR_NAV_ENTRIES: readonly SidebarNavEntry[] = Object.freeze([
  {
    id: "builtin.overview",
    labelKey: "nav.overview",
    icon: "home",
    accessibilityLabel: "nav-overview",
    specificity: 2,
    isActive: ctx => ctx.scene === "overview",
    open: () => navigateScene("overview"),
  },
  {
    id: "builtin.task-board",
    labelKey: "nav.routines",
    icon: "calendar",
    accessibilityLabel: "nav-task-board",
    specificity: 2,
    isActive: ctx => ctx.scene === "task-board",
    open: () => navigateScene("task-board"),
  },
  {
    id: "builtin.library",
    labelKey: "nav.library",
    icon: "package",
    accessibilityLabel: "nav-library",
    specificity: 1,
    isActive: ctx => ctx.scene === "library" && !ctx.spaceShortcutActive,
    open: ctx => {
      if (ctx.spaceShortcutActive) closeSpacePage();
      navigateScene("library");
    },
  },
  {
    id: "builtin.assistants",
    labelKey: "nav.assistants",
    icon: LIBRARY_TAB_ICONS.assistants,
    accessibilityLabel: "nav-assistants",
    specificity: 2,
    isActive: ctx => ctx.scene === "library" && ctx.libraryTab === "assistants",
    open: ctx => openLibrarySection("assistants", ctx.spaceShortcutActive),
  },
  {
    id: "builtin.agents",
    labelKey: "nav.agents",
    icon: LIBRARY_TAB_ICONS.agents,
    accessibilityLabel: "nav-agents",
    specificity: 2,
    isActive: ctx => ctx.scene === "library" && ctx.libraryTab === "agents",
    open: ctx => openLibrarySection("agents", ctx.spaceShortcutActive),
  },
  {
    id: "builtin.skills",
    labelKey: "nav.skills",
    icon: LIBRARY_TAB_ICONS.skills,
    accessibilityLabel: "nav-skills",
    specificity: 2,
    isActive: ctx => ctx.scene === "library" && ctx.libraryTab === "skills",
    open: ctx => openLibrarySection("skills", ctx.spaceShortcutActive, () => skillsTab.set("installed")),
  },
  {
    id: "builtin.spaces",
    labelKey: "nav.spaces",
    icon: LIBRARY_TAB_ICONS.spaces,
    accessibilityLabel: "nav-spaces",
    specificity: 2,
    isActive: ctx => ctx.scene === "library" && ctx.libraryTab === "spaces" && !ctx.spaceShortcutActive,
    open: ctx => openLibrarySection("spaces", ctx.spaceShortcutActive, () => spacesView.set("library")),
  },
]);

const ENTRY_BY_ID = new Map<string, SidebarNavEntry>(
  SIDEBAR_NAV_ENTRIES.map(entry => [entry.id, entry]),
);

export function sidebarNavEntryById(id: string): SidebarNavEntry | undefined {
  return ENTRY_BY_ID.get(id);
}

/**
 * Picks at most one pinned entry to highlight for the current route.
 * Higher-specificity entries (individual Library tabs) beat `builtin.library`.
 */
export function selectedSidebarNavId(
  pinnedIds: readonly string[],
  context: SidebarNavActiveContext,
): string | null {
  let winner: SidebarNavEntry | null = null;
  for (const id of pinnedIds) {
    const entry = ENTRY_BY_ID.get(id);
    if (!entry || !entry.isActive(context)) continue;
    if (!winner || entry.specificity > winner.specificity) winner = entry;
  }
  return winner?.id ?? null;
}

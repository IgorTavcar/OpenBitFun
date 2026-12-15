// Left sidebar pinned navigation preference: which top-level entries sit under
// Search in the left navigation panel, and in what order.
//
// Canonical persistence lives on the entry host at `appearance.sidebar_pinned_items`
// (synced peer-to-peer through Account Settings Sync); NSH `Storage` keeps a
// fast frame-0 cache under `openbitfun:appearance:sidebar`.
//
// Compatibility:
// - `version: 1` records written by 1.x desktop stored only items below a fixed
//   Home entry (`builtin.todos`, `builtin.miniapps`, `builtin.skills.installed`,
//   etc.); reading them prepends `builtin.overview` and maps legacy aliases.
// - `version: 2` records store the complete ordered list (including `overview`,
//   and may be empty `[]`).
// - Unknown non-empty IDs from newer builds are preserved on read and write.
// - Corrupted or future-version local records are never silently deleted: the
//   editor becomes read-only until the user explicitly chooses "Restore defaults".

import { Storage, computed, signal } from "nsh";
import { getEntryConfig, setEntryConfig } from "./api";
import { backendConnection, nativeWindow } from "./bridge";
import { compactLayout } from "./theme";

export const SIDEBAR_PINS_STORAGE_KEY = "openbitfun:appearance:sidebar";
export const HOST_SIDEBAR_PINS_PATH = "appearance.sidebar_pinned_items";
const STORAGE_SCHEMA_VERSION = 2;

export const DESKTOP_DEFAULT_SIDEBAR_PINS: readonly string[] = Object.freeze([
  "builtin.overview",
  "builtin.task-board",
]);
export const WEB_DEFAULT_SIDEBAR_PINS: readonly string[] = Object.freeze([
  "builtin.library",
  "builtin.task-board",
]);

/** Normalize local and synced IDs before deduplication, keeping the first position. */
const LEGACY_ID_ALIASES: Readonly<Record<string, string>> = {
  "builtin.todos": "builtin.task-board",
  "builtin.routines": "builtin.task-board",
  "builtin.miniapps": "builtin.spaces",
  "builtin.skills.installed": "builtin.skills",
};

/** Retired 1.x page that moved into Settings; kept on disk but hidden from UI and reordering. */
const HIDDEN_RETIRED_IDS = new Set<string>(["builtin.external-import"]);

export function isVisibleSidebarPin(id: string): boolean {
  return !HIDDEN_RETIRED_IDS.has(id);
}

export function defaultSidebarPins(desktop = nativeWindow() && !compactLayout()): readonly string[] {
  return desktop ? DESKTOP_DEFAULT_SIDEBAR_PINS : WEB_DEFAULT_SIDEBAR_PINS;
}

export type SidebarPinsIssue = "read" | "version" | "write" | null;

/** `null`: untouched default (surface-specific); `string[]`: explicit user selection (may be empty). */
const storedSidebarPins = signal<string[] | null>(null);
export const sidebarPinsIssue = signal<SidebarPinsIssue>(null);
export const sidebarPinsReadOnly = computed(() => sidebarPinsIssue() === "read" || sidebarPinsIssue() === "version");

let localEnvelope: Record<string, unknown> = {};
let localWrites = Promise.resolve();
let hostWrites = Promise.resolve();
let pinsRevision = 0;
let latestHostRead = 0;

function normalizePinList(raw: readonly unknown[], options: { prependOverviewForV1?: boolean } = {}): string[] | null {
  const seen = new Set<string>();
  const result: string[] = [];
  const push = (id: string) => {
    const trimmed = id.trim();
    if (!trimmed) return;
    const mapped = LEGACY_ID_ALIASES[trimmed] ?? trimmed;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      result.push(mapped);
    }
  };
  if (options.prependOverviewForV1) push("builtin.overview");
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) return null;
    push(item);
  }
  return result;
}

/** Visible pinned IDs currently in force for the given surface mode. */
export function effectiveSidebarPins(desktop = nativeWindow() && !compactLayout()): readonly string[] {
  const raw = storedSidebarPins() ?? defaultSidebarPins(desktop);
  return raw.filter(isVisibleSidebarPin);
}

/** True when the visible pinned list matches the surface default and no storage issue is active. */
export function isSidebarPinsDefault(desktop = nativeWindow() && !compactLayout()): boolean {
  if (sidebarPinsIssue() !== null) return false;
  const current = effectiveSidebarPins(desktop);
  const expected = defaultSidebarPins(desktop);
  return current.length === expected.length && current.every((id, index) => id === expected[index]);
}

function sameList(left: readonly string[] | null, right: readonly string[] | null): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

/** Fast frame-0 local read from NSH `Storage`. */
export async function loadSidebarPins(): Promise<void> {
  const revision = pinsRevision;
  try {
    const raw = await Storage.getItem(SIDEBAR_PINS_STORAGE_KEY);
    if (revision !== pinsRevision) return;
    if (raw === null || raw === undefined || !raw.trim()) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sidebarPinsIssue.set("read");
      return;
    }
    const candidate = parsed as Record<string, unknown>;
    const version = candidate.version;
    if (version !== undefined && version !== 1 && version !== STORAGE_SCHEMA_VERSION) {
      sidebarPinsIssue.set("version");
      return;
    }
    if (!Array.isArray(candidate.pinnedIds)) {
      sidebarPinsIssue.set("read");
      return;
    }
    const normalized = normalizePinList(candidate.pinnedIds, { prependOverviewForV1: version === 1 });
    if (normalized === null) {
      sidebarPinsIssue.set("read");
      return;
    }
    localEnvelope = { ...candidate };
    storedSidebarPins.set(normalized);
    sidebarPinsIssue.set(null);
  } catch {
    if (revision === pinsRevision) sidebarPinsIssue.set("read");
  }
}

/**
 * Reconciles with the entry host's `appearance.sidebar_pinned_items` (account
 * settings sync). An untouched host receives this surface's customized list once.
 */
export async function syncSidebarPinsFromHost(): Promise<void> {
  const read = ++latestHostRead;
  const revision = pinsRevision;
  const connection = backendConnection();
  const current = () => read === latestHostRead && revision === pinsRevision && backendConnection() === connection;
  await hostWrites;
  if (!current()) return;
  let stored: unknown;
  try {
    stored = await getEntryConfig(HOST_SIDEBAR_PINS_PATH);
  } catch {
    return;
  }
  if (!current()) return;
  if (Array.isArray(stored)) {
    const normalized = normalizePinList(stored);
    if (normalized === null) return;
    if (!sameList(storedSidebarPins(), normalized) || sidebarPinsIssue() !== null) {
      applyPins(normalized, { toHost: false, force: true });
    }
  } else if (stored == null && storedSidebarPins() !== null && !sidebarPinsReadOnly()) {
    persistPins(storedSidebarPins()!, { toHost: true });
  }
}

function applyPins(next: string[], options: { toHost: boolean; force?: boolean }): void {
  if (!options.force && sidebarPinsReadOnly()) return;
  if (!options.force && sameList(storedSidebarPins(), next) && sidebarPinsIssue() === null) return;
  pinsRevision += 1;
  storedSidebarPins.set(next);
  sidebarPinsIssue.set(null);
  persistPins(next, { toHost: options.toHost });
}

function persistPins(next: string[], options: { toHost: boolean }): void {
  const revision = pinsRevision;
  const connection = backendConnection();
  const payload = JSON.stringify({ ...localEnvelope, version: STORAGE_SCHEMA_VERSION, pinnedIds: next });
  localWrites = localWrites
    .then(() => Storage.setItem(SIDEBAR_PINS_STORAGE_KEY, payload))
    .then(() => {
      localEnvelope = { ...localEnvelope, version: STORAGE_SCHEMA_VERSION, pinnedIds: next };
    })
    .catch(() => {
      if (revision === pinsRevision) sidebarPinsIssue.set("write");
    });
  if (!options.toHost) return;
  hostWrites = hostWrites
    .then(async () => {
      if (backendConnection() === connection) await setEntryConfig(HOST_SIDEBAR_PINS_PATH, next);
    })
    .catch(() => {
      // An older or unreachable host keeps the customized list in this surface's cache.
    });
}

function currentEditableList(desktop: boolean): string[] {
  return [...(storedSidebarPins() ?? defaultSidebarPins(desktop))];
}

/** Appends `id` to the pinned list when not already present. */
export function pinSidebarItem(id: string, desktop = nativeWindow() && !compactLayout()): void {
  const trimmed = id.trim();
  if (!trimmed || sidebarPinsReadOnly()) return;
  const list = currentEditableList(desktop);
  if (list.includes(trimmed)) return;
  applyPins([...list, trimmed], { toHost: true });
}

/** Removes `id` from the pinned list. */
export function unpinSidebarItem(id: string, desktop = nativeWindow() && !compactLayout()): void {
  if (sidebarPinsReadOnly()) return;
  const list = currentEditableList(desktop);
  if (!list.includes(id)) return;
  applyPins(list.filter(entry => entry !== id), { toHost: true });
}

/** Moves `id` up (`-1`) or down (`1`) among visible pinned items. */
export function moveSidebarItem(id: string, direction: -1 | 1, desktop = nativeWindow() && !compactLayout()): void {
  if (sidebarPinsReadOnly()) return;
  const list = currentEditableList(desktop);
  const index = list.indexOf(id);
  if (index < 0) return;
  let target = index + direction;
  while (target >= 0 && target < list.length && !isVisibleSidebarPin(list[target]!)) target += direction;
  if (target < 0 || target >= list.length) return;
  [list[index], list[target]] = [list[target]!, list[index]!];
  applyPins(list, { toHost: true });
}

/**
 * Restores the surface's default pinned items and explicitly writes them so
 * Account Settings Sync propagates the reset across devices and replaces any
 * unreadable local record.
 */
export function resetSidebarPins(desktop = nativeWindow() && !compactLayout()): void {
  localEnvelope = {};
  applyPins([...defaultSidebarPins(desktop)], { toHost: true, force: true });
}

export function clearSidebarPinsWriteIssue(): void {
  if (sidebarPinsIssue() === "write") sidebarPinsIssue.set(null);
}

// Shortcut remapping and cross-platform shortcut dispatch.
// The shell and contextual views bind shortcuts by id (`SHORTCUT_DEFINITIONS`),
// and user overrides live in `app.keybindings` as
// `{ __version__: 1, overrides: { id: { key, ctrl, control?, shift, alt, meta } } }`
// (a legacy flat map is still read for upgrade compatibility).
// Settings › Shortcuts lists these shortcuts, records a new keystroke, validates
// conflicts and OS/browser reservations, and persists through `set_config`.

import { cleanup, effect, keymap, platform, signal } from "nsh";
import { entryDeviceId, fleetActive, invokeCommand } from "./bridge";
import type { MessageKey } from "./locales/en-US";
import { superAgentUi } from "./productGates"; // wave23-E

export interface ShortcutDefinition {
  id: string;
  /** The default desktop keystroke, as `keymap` names it (`"mod+k"`, `"ctrl+g"`). */
  keystroke: string;
  /** Optional browser-safe default when `keystroke` is reserved by browsers on web. */
  webKeystroke?: string;
  labelKey: MessageKey;
  /** Shell-wide binding vs view/editor contextual binding. */
  scope?: "shell" | "view";
}

/** The app's configurable shortcuts, in the order Settings lists them. */
export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  { id: "search.global", keystroke: "mod+k", labelKey: "shortcuts.action.search", scope: "shell" },
  // wave23-E: ⌘N / Ctrl+N starts a session on desktop; on web browsers keep mod+n so Alt+N is used.
  {
    id: "chat.newSession",
    keystroke: "mod+n",
    webKeystroke: "alt+n",
    labelKey: superAgentUi() ? "shortcuts.action.newConversation" : "nav.newSession",
    scope: "shell",
  },
  { id: "panel.toggleLeft", keystroke: "mod+b", labelKey: "shortcuts.action.sidebar", scope: "shell" },
  { id: "panel.toggleRight", keystroke: "mod+j", labelKey: "shortcuts.action.sidePane", scope: "shell" },
  { id: "panel.toggleTerminal", keystroke: "ctrl+`", labelKey: "shortcuts.action.terminal", scope: "shell" },
  { id: "file.save", keystroke: "mod+s", labelKey: "shortcuts.action.save", scope: "view" },
  { id: "search.inView", keystroke: "mod+f", labelKey: "shortcuts.action.find", scope: "view" },
  // Ctrl+G across all platforms matches VS Code and preserves macOS Cmd+G / Cmd+Shift+G for Find Next / Previous.
  { id: "editor.goToLine", keystroke: "ctrl+g", labelKey: "shortcuts.action.goToLine", scope: "view" },
  {
    id: "tab.close",
    keystroke: "mod+w",
    webKeystroke: "alt+w",
    labelKey: "shortcuts.action.closeTab",
    scope: "shell",
  },
  { id: "scene.openSettings", keystroke: "mod+,", labelKey: "shortcuts.action.settings", scope: "shell" },
];

interface StoredBinding {
  key: string;
  ctrl?: boolean;
  /** Explicit physical Control modifier (distinct from primary `mod` on macOS). */
  control?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
}

/** The overrides as keystrokes, by id; what the shell binds instead of the defaults. */
export const keybindingOverrides = signal<Record<string, string>>({});
/** The raw stored entries, kept so a write preserves ids this client does not list. */
let storedEntries: Record<string, unknown> = {};
export const keybindingsLoaded = signal(false);
export const shortcutRecording = signal<string | null>(null);
export const shortcutNotice = signal("");

/** Focus state signals used to avoid stealing keys owned by Terminal or Markdown rich formatting. */
export const terminalFocused = signal(false);
export const markdownVisualFocused = signal(false);
export const codeEditorFocused = signal(false);

const KEY_PART_ORDER = ["mod", "ctrl", "shift", "alt"] as const;

export function canonicalizeKeystroke(raw: string): string {
  const parts = raw
    .trim()
    .toLowerCase()
    .split("+")
    .filter(Boolean);
  if (parts.length === 0) return "";
  const key = parts.pop()!;
  const mods = new Set(parts);
  const ordered: string[] = [];
  for (const mod of KEY_PART_ORDER) {
    if (mods.has(mod)) ordered.push(mod);
  }
  ordered.push(key);
  return ordered.join("+");
}

export function keystrokeFromBinding(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.key !== "string" || !value.key.trim()) return null;
  const parts: string[] = [];
  // The desktop treats `ctrl` (or legacy `meta`) as the primary modifier (`mod`, Command on macOS).
  if (value.ctrl === true || value.meta === true) parts.push("mod");
  if (value.control === true) parts.push("ctrl");
  if (value.shift === true) parts.push("shift");
  if (value.alt === true) parts.push("alt");
  parts.push(value.key.trim().toLowerCase());
  return canonicalizeKeystroke(parts.join("+"));
}

function bindingFromKeystroke(keystroke: string): StoredBinding {
  const parts = canonicalizeKeystroke(keystroke).split("+");
  const key = parts.pop() ?? "";
  const hasMod = parts.includes("mod");
  const hasControl = parts.includes("ctrl");
  const stored: StoredBinding = {
    key,
    ctrl: hasMod,
    shift: parts.includes("shift"),
    alt: parts.includes("alt"),
    meta: false,
  };
  if (hasControl) stored.control = true;
  return stored;
}

/** The entries of a stored document: version 1, or the legacy flat map. */
export function readStoredEntries(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const doc = raw as Record<string, unknown>;
  if (doc.__version__ === 1 && doc.overrides && typeof doc.overrides === "object") {
    return { ...(doc.overrides as Record<string, unknown>) };
  }
  if ("__version__" in doc) return {};
  return Object.fromEntries(Object.entries(doc).filter(([id]) => !id.startsWith("__")));
}

export function readKeybindingOverrides(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, value] of Object.entries(readStoredEntries(raw))) {
    const keystroke = keystrokeFromBinding(value);
    if (keystroke) out[id] = keystroke;
  }
  return out;
}

export function applyStoredKeybindings(raw: unknown): void {
  storedEntries = readStoredEntries(raw);
  keybindingOverrides.set(readKeybindingOverrides(raw));
  keybindingsLoaded.set(true);
}

/** Shortcuts belong to this client's entry device, never a remote peer `deviceContext()`. */
function localTarget(): { target: string } | undefined {
  if (!fleetActive()) return undefined;
  const entry = entryDeviceId();
  return entry ? { target: entry } : undefined;
}

export async function loadKeybindings(): Promise<void> {
  try {
    applyStoredKeybindings(
      await invokeCommand<unknown>(
        "get_config",
        { path: "app.keybindings", skipRetryOnNotFound: true },
        localTarget(),
      ),
    );
  } catch {
    // No document yet: every shortcut is its default.
    applyStoredKeybindings(null);
  }
}

export function shortcutDefinition(id: string): ShortcutDefinition | undefined {
  return SHORTCUT_DEFINITIONS.find(item => item.id === id);
}

/** The default keystroke for `definition` on this runtime (desktop vs web). */
export function defaultKeystroke(definition: ShortcutDefinition): string {
  if (platform.os === "web" && definition.webKeystroke) return definition.webKeystroke;
  return definition.keystroke;
}

/** The keystroke a shortcut runs on now. */
export function effectiveKeystroke(definition: ShortcutDefinition): string {
  return keybindingOverrides()[definition.id] ?? defaultKeystroke(definition);
}

/** The active keystroke for `id`, falling back to `fallback` when `id` is not registered. */
export function effectiveKeystrokeById(id: string, fallback = ""): string {
  const definition = shortcutDefinition(id);
  return definition ? effectiveKeystroke(definition) : fallback;
}

/** Normalizes a keystroke for conflict comparison on the active keyboard layout. */
export function comparableKeystroke(keystroke: string, apple = commandIsPrimary()): string {
  const parts = canonicalizeKeystroke(keystroke).split("+");
  const key = parts.pop() ?? "";
  const mods = new Set(parts);
  // On non-Apple platforms `mod` and `ctrl` are the same physical Control key.
  if (!apple && mods.has("ctrl")) {
    mods.delete("ctrl");
    mods.add("mod");
  }
  const ordered: string[] = [];
  for (const mod of KEY_PART_ORDER) {
    if (mods.has(mod)) ordered.push(mod);
  }
  ordered.push(key);
  return ordered.join("+");
}

/** The shortcut that already uses `keystroke`, other than `exceptId`. */
export function shortcutUsing(keystroke: string, exceptId: string): ShortcutDefinition | null {
  const target = comparableKeystroke(keystroke);
  return (
    SHORTCUT_DEFINITIONS.find(
      item => item.id !== exceptId && comparableKeystroke(effectiveKeystroke(item)) === target,
    ) ?? null
  );
}

/**
 * Re-reads the latest `app.keybindings` from this client's entry device before
 * applying `mutate` so concurrent or synced changes are never clobbered by a
 * stale load-time snapshot.
 */
async function updateStoredEntries(mutate: (entries: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const target = localTarget();
  let base: Record<string, unknown>;
  try {
    const fresh = await invokeCommand<unknown>(
      "get_config",
      { path: "app.keybindings", skipRetryOnNotFound: true },
      target,
    );
    base = fresh != null ? readStoredEntries(fresh) : { ...storedEntries };
  } catch {
    base = { ...storedEntries };
  }
  const next = mutate(base);
  const document = { __version__: 1, overrides: next };
  await invokeCommand<unknown>("set_config", { path: "app.keybindings", value: document }, target);
  applyStoredKeybindings(document);
}

/** Stores `keystroke` for `id`; the platform default keystroke removes the override. */
export async function setShortcut(id: string, keystroke: string): Promise<void> {
  const definition = shortcutDefinition(id);
  if (!definition) return;
  const normalized = canonicalizeKeystroke(keystroke);
  await updateStoredEntries(entries => {
    const next = { ...entries };
    if (comparableKeystroke(normalized) === comparableKeystroke(defaultKeystroke(definition))) delete next[id];
    else next[id] = bindingFromKeystroke(normalized);
    return next;
  });
}

export async function resetShortcut(id: string): Promise<void> {
  await updateStoredEntries(entries => {
    const next = { ...entries };
    delete next[id];
    return next;
  });
}

export async function resetAllShortcuts(): Promise<void> {
  const listed = new Set(SHORTCUT_DEFINITIONS.map(item => item.id));
  await updateStoredEntries(entries =>
    Object.fromEntries(Object.entries(entries).filter(([id]) => !listed.has(id))),
  );
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "OS", "CapsLock", "Fn", "AltGraph"]);

const NAMED_KEYS: Record<string, string> = {
  " ": "space",
  Spacebar: "space",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Escape: "escape",
  Enter: "enter",
  Backspace: "backspace",
  Delete: "delete",
  Tab: "tab",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  Insert: "insert",
};

/** Physical DOM `KeyboardEvent.code` values for US punctuation keys (survives Shift & macOS Option chords). */
const PUNCTUATION_CODES: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  Semicolon: ";",
  Quote: "'",
};

/** Whether the primary modifier is Command here: Apple platforms, and a browser on one. */
export function commandIsPrimary(): boolean {
  try {
    return keymap.label("mod+a").includes("\u2318");
  } catch {
    return platform.os === "macos" || platform.os === "ios";
  }
}

/**
 * Keystrokes a browser keeps for itself (new window/tab, close tab, reload,
 * address bar, tab switching, quit): on the web they never reach the page, so
 * they are neither bound nor shown as the app's.
 */
const BROWSER_RESERVED_KEYSTROKES = new Set([
  "mod+n",
  "mod+shift+n",
  "mod+t",
  "mod+shift+t",
  "mod+w",
  "mod+shift+w",
  "mod+r",
  "mod+shift+r",
  "mod+l",
  "mod+tab",
  "mod+shift+tab",
  "mod+q",
]);

/** Keystrokes NSH refuses to bind on Apple platforms (`nsh-core::keymap::Keystroke::reserved`). */
const APPLE_SYSTEM_RESERVED_KEYSTROKES = new Set([
  "mod+q",
  "mod+h",
  "mod+alt+h",
  "mod+m",
  "mod+ctrl+f",
]);

/** Keystrokes NSH refuses to bind on Windows/Linux/Android (`nsh-core::keymap::Keystroke::reserved`). */
const NON_APPLE_SYSTEM_RESERVED_KEYSTROKES = new Set([
  "mod+q",
  "ctrl+q",
  "alt+f4",
  "f11",
]);

export type ReservedKeystrokeReason = "browser" | "system";

export function keystrokeReservedOn(keystroke: string, os: string): ReservedKeystrokeReason | null {
  const norm = canonicalizeKeystroke(keystroke);
  if (!norm) return null;
  if (os === "web") {
    return BROWSER_RESERVED_KEYSTROKES.has(norm) ? "browser" : null;
  }
  if (os === "macos" || os === "ios") {
    return APPLE_SYSTEM_RESERVED_KEYSTROKES.has(norm) ? "system" : null;
  }
  return NON_APPLE_SYSTEM_RESERVED_KEYSTROKES.has(norm) ? "system" : null;
}

export function keystrokeReservedReason(keystroke: string): ReservedKeystrokeReason | null {
  return keystrokeReservedOn(keystroke, platform.os);
}

export function keystrokeReservedHere(keystroke: string): boolean {
  return keystrokeReservedReason(keystroke) !== null;
}

function fallbackKeystrokeLabel(keystroke: string, apple = commandIsPrimary()): string {
  const parts = canonicalizeKeystroke(keystroke).split("+");
  const key = parts.pop() ?? "";
  if (!key) return "";
  const keyText = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1);
  if (apple) {
    let prefix = "";
    if (parts.includes("ctrl")) prefix += "\u2303";
    if (parts.includes("alt")) prefix += "\u2325";
    if (parts.includes("shift")) prefix += "\u21e7";
    if (parts.includes("mod")) prefix += "\u2318";
    return prefix + keyText;
  }
  const labels: string[] = [];
  if (parts.includes("mod") || parts.includes("ctrl")) labels.push("Ctrl");
  if (parts.includes("alt")) labels.push("Alt");
  if (parts.includes("shift")) labels.push("Shift");
  labels.push(keyText);
  return labels.join("+");
}

/** Formats a keystroke for tooltips / hints / badges, returning `""` if reserved on this runtime. */
export function formatKeystrokeLabel(keystroke: string): string {
  const norm = canonicalizeKeystroke(keystroke);
  if (!norm || keystrokeReservedHere(norm)) return "";
  try {
    return keymap.label(norm) || fallbackKeystrokeLabel(norm);
  } catch {
    return fallbackKeystrokeLabel(norm);
  }
}

/** Reactive display label for a registered shortcut id (follows user overrides and platform conventions). */
export function shortcutLabelFor(id: string): string {
  const keystroke = effectiveKeystrokeById(id);
  return keystroke ? formatKeystrokeLabel(keystroke) : "";
}

/**
 * A pressed key as a keystroke (`"mod+shift+p"`, `"ctrl+g"`), or `null` while
 * only modifiers are down. A shortcut needs the primary modifier, Control, or
 * Alt so plain typing never fires it.
 */
export function keystrokeFromKeyEvent(
  event: {
    key: string;
    code?: string;
    modifiers: { control: boolean; alt: boolean; shift: boolean; platform: boolean; altGraph?: boolean };
  },
  options?: { apple?: boolean },
): string | null {
  // AltGr holds Ctrl and Alt to type a character (`@`, `ę`): that is text.
  if (event.modifiers.altGraph) return null;
  if (MODIFIER_KEYS.has(event.key) || event.key === "Unidentified") return null;
  const code = event.code ?? "";
  let key = NAMED_KEYS[event.key] ?? "";
  if (!key && /^Key[A-Z]$/.test(code)) key = code.slice(3).toLowerCase();
  else if (!key && /^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (!key && code in PUNCTUATION_CODES) key = PUNCTUATION_CODES[code];
  else if (!key && /^F([1-9]|1[0-9]|2[0-4])$/.test(event.key)) key = event.key.toLowerCase();
  else if (!key && /^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code.toLowerCase();
  else if (!key && event.key.length === 1 && event.key.charCodeAt(0) >= 0x21 && event.key.charCodeAt(0) <= 0x7e) {
    key = event.key.toLowerCase();
  }
  if (!key) return null;
  const apple = options?.apple ?? commandIsPrimary();
  const parts: string[] = [];
  // `mod` is Command on Apple platforms (a browser on a Mac included) and Ctrl
  // elsewhere; on Apple platforms Control is preserved as explicit `ctrl`.
  if (apple) {
    if (event.modifiers.platform) parts.push("mod");
    if (event.modifiers.control) parts.push("ctrl");
  } else if (event.modifiers.control) {
    parts.push("mod");
  }
  if (event.modifiers.shift) parts.push("shift");
  if (event.modifiers.alt) parts.push("alt");
  if (!parts.includes("mod") && !parts.includes("ctrl") && !parts.includes("alt")) return null;
  parts.push(key);
  return canonicalizeKeystroke(parts.join("+"));
}

// ── Contextual shortcut action registry & RichEditor forwarding ──────────────

const shortcutActionStacks = new Map<string, Array<() => boolean | void>>();

/**
 * Registers a handler for shortcut `id` on a LIFO stack so modal/contextual
 * surfaces take precedence over scene-level handlers while mounted.
 */
export function registerShortcutAction(id: string, handler: () => boolean | void): () => void {
  let stack = shortcutActionStacks.get(id);
  if (!stack) {
    stack = [];
    shortcutActionStacks.set(id, stack);
  }
  stack.push(handler);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const list = shortcutActionStacks.get(id);
    if (!list) return;
    const idx = list.lastIndexOf(handler);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) shortcutActionStacks.delete(id);
  };
}

/** Runs the topmost registered handler for `id`, walking down the stack if a handler returns `false`. */
export function dispatchShortcutAction(id: string): boolean {
  const stack = shortcutActionStacks.get(id);
  if (!stack || stack.length === 0) return false;
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const result = stack[index]();
    if (result !== false) return true;
  }
  return false;
}

const PM_NAMED_KEYS: Record<string, string> = {
  space: "Space",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  escape: "Escape",
  enter: "Enter",
  backspace: "Backspace",
  delete: "Delete",
  tab: "Tab",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
};

// A remap onto a navigation key remains usable outside an editor. While editing,
// the platform owns character, word, line and selection movement.
export function isCaretShortcut(keystroke: string): boolean {
  const key = keystroke.trim().toLowerCase().split("+").at(-1) ?? "";
  return /^(?:arrow)?(?:left|right|up|down)$|^(?:home|end|pageup|pagedown)$/.test(key);
}

/** Text-editing chords that a focused RichEditor must always keep for itself. */
const TEXT_EDITING_PM_KEYS = new Set([
  "Mod-a",
  "Mod-c",
  "Mod-v",
  "Mod-x",
  "Mod-y",
  "Mod-z",
  "Mod-Shift-z",
]);

/** Formatting chords owned by `MarkdownDocumentEditor` when editing rich Markdown. */
const MARKDOWN_FORMATTING_PM_KEYS = new Set([
  ...TEXT_EDITING_PM_KEYS,
  "Mod-b",
  "Mod-i",
  "Mod-e",
  "Mod-Shift-x",
  "Mod-Shift-7",
  "Mod-Shift-8",
  "Mod-Shift-9",
  "Mod-Alt-0",
  "Mod-Alt-1",
  "Mod-Alt-2",
  "Mod-Alt-3",
  "Mod-Alt-4",
  "Mod-Alt-5",
  "Mod-Alt-6",
]);

/** Converts an NSH keystroke (`"mod+shift+k"`, `"ctrl+\`"`) into RichEditor/ProseMirror key syntax. */
export function nshKeystrokeToProseMirror(keystroke: string): string | null {
  const norm = canonicalizeKeystroke(keystroke);
  if (!norm) return null;
  const parts = norm.split("+");
  const rawKey = parts.pop() ?? "";
  if (!rawKey) return null;
  const key = PM_NAMED_KEYS[rawKey] ?? rawKey;
  const mods: string[] = [];
  if (parts.includes("mod")) mods.push("Mod");
  if (parts.includes("ctrl")) mods.push("Ctrl");
  if (parts.includes("alt")) mods.push("Alt");
  if (parts.includes("shift")) mods.push("Shift");
  if (mods.length === 0) return key;
  return `${mods.join("-")}-${key}`;
}

function isRichEditorSwallowedKeystroke(keystroke: string): boolean {
  const norm = canonicalizeKeystroke(keystroke);
  const parts = norm.split("+");
  parts.pop();
  return parts.includes("mod") || parts.includes("ctrl");
}

/**
 * Returns the ProseMirror key names a focused `RichEditor` should forward back
 * to the app's shortcut dispatcher (ensuring shell/save/find shortcuts work
 * inside `PromptReferenceEditor` and `MarkdownDocumentEditor` on desktop AND web).
 */
export function richEditorForwardKeys(options: {
  preserveMarkdownFormatting?: boolean;
  includeIds?: readonly string[];
} = {}): string[] {
  const blocked = options.preserveMarkdownFormatting ? MARKDOWN_FORMATTING_PM_KEYS : TEXT_EDITING_PM_KEYS;
  const allowed = options.includeIds ? new Set(options.includeIds) : null;
  const keys = new Set<string>();
  for (const def of SHORTCUT_DEFINITIONS) {
    if (allowed && !allowed.has(def.id)) continue;
    const chord = effectiveKeystroke(def);
    if (!chord || isCaretShortcut(chord) || keystrokeReservedHere(chord) || !isRichEditorSwallowedKeystroke(chord)) continue;
    const pm = nshKeystrokeToProseMirror(chord);
    if (!pm || blocked.has(pm)) continue;
    keys.add(pm);
  }
  return [...keys];
}

/** Dispatches a forwarded `RichEditorPlugin.captureKeys` keystroke to the matching registered shortcut. */
export function dispatchRichEditorKey(
  pmKey: string,
  options: { preserveMarkdownFormatting?: boolean; includeIds?: readonly string[] } = {},
): boolean {
  const blocked = options.preserveMarkdownFormatting ? MARKDOWN_FORMATTING_PM_KEYS : TEXT_EDITING_PM_KEYS;
  if (blocked.has(pmKey)) return false;
  const allowed = options.includeIds ? new Set(options.includeIds) : null;
  for (const def of SHORTCUT_DEFINITIONS) {
    if (allowed && !allowed.has(def.id)) continue;
    const chord = effectiveKeystroke(def);
    if (!chord || isCaretShortcut(chord) || keystrokeReservedHere(chord)) continue;
    if (nshKeystrokeToProseMirror(chord) === pmKey) {
      return dispatchShortcutAction(def.id);
    }
  }
  return false;
}

/**
 * Whether a shell-level `keymap.bind` for `id` / `keystroke` should take
 * precedence over focused rich/code views (`overFocused: true`) right now.
 * - Yields `Ctrl+*` to `<Terminal>` on Windows/Linux (except `panel.toggleTerminal`).
 * - Yields Markdown formatting chords (`Mod+B`, `Mod+I`, ...) to a focused visual Markdown editor.
 */
export function shortcutNeedsOverFocused(id: string, keystroke: string): boolean {
  const norm = canonicalizeKeystroke(keystroke);
  const parts = norm.split("+");
  parts.pop();
  const usesCtrlOrMod = parts.includes("mod") || parts.includes("ctrl");
  // While a terminal viewport is mounted on Windows/Linux (and a code editor is not actively focused),
  // keep `Ctrl+*` chords below the terminal's own keymap so shell controls (Ctrl+K/B/J/W/N/S/F) reach the PTY.
  if (terminalFocused() && !codeEditorFocused() && !commandIsPrimary() && usesCtrlOrMod && id !== "panel.toggleTerminal") {
    return false;
  }
  if (markdownVisualFocused()) {
    const pm = nshKeystrokeToProseMirror(norm);
    if (pm && MARKDOWN_FORMATTING_PM_KEYS.has(pm)) return false;
  }
  return true;
}

export function bindAppShortcut(
  id: string,
  keystroke: string,
  handler: () => void,
  overFocused = shortcutNeedsOverFocused(id, keystroke),
): (() => void) | undefined {
  if (!keystroke || keystrokeReservedHere(keystroke)) return;
  const caret = isCaretShortcut(keystroke);
  try {
    return keymap.bind(keystroke, handler, {
      when: caret ? "notEditing" : "always",
      overFocused: !caret && overFocused,
    });
  } catch (error) {
    console.warn(`Shortcut ${keystroke} for ${id} cannot be bound here`, error);
    return undefined;
  }
}

/**
 * Registers a contextual shortcut handler on the LIFO action stack and binds
 * its effective keystroke reactively with `keymap.bind`. Automatically follows
 * user overrides in Settings › Shortcuts, suspends while recording a new
 * shortcut, respects OS/browser reservations, and yields to Terminal / Markdown
 * formatting when appropriate. Must be called inside a component or reactive owner.
 */
export function bindShortcutById(
  id: string,
  handler: () => boolean | void,
  options: { active?: () => boolean; overFocused?: boolean } = {},
): void {
  cleanup(registerShortcutAction(id, handler));
  effect(() => {
    if (shortcutRecording()) return;
    if (options.active && !options.active()) return;
    const keystroke = effectiveKeystrokeById(id);
    return bindAppShortcut(id, keystroke, () => { dispatchShortcutAction(id); }, options.overFocused);
  });
}

// Cross-platform shortcut parsing, reservation, conflict, and RichEditor forwarding tests.
import { expect, test } from "nsh/test";
import { keyHintTokenGap, splitKeyHintTokens } from "../../../design-system/packages/nsh-ui/src/selection";
import {
  codeEditorFocused,
  comparableKeystroke,
  keystrokeFromBinding,
  keystrokeFromKeyEvent,
  keystrokeReservedOn,
  markdownVisualFocused,
  nshKeystrokeToProseMirror,
  readKeybindingOverrides,
  shortcutNeedsOverFocused,
  terminalFocused,
} from "../src/shortcutsStore";

const mods = { control: false, alt: false, shift: false, platform: false, altGraph: false };

test("AltGr characters are text, not shortcuts", () => {
  // Windows reports Ctrl+Alt held for an AltGr character such as `@`.
  expect(keystrokeFromKeyEvent({ key: "q", code: "KeyQ", modifiers: { ...mods, control: true, alt: true, altGraph: true } })).toBeNull();
  expect(keystrokeFromKeyEvent({ key: "k", code: "KeyK", modifiers: { ...mods, alt: true } })).toBe("alt+k");
  // Only modifiers, or no primary modifier and no Alt: nothing to record.
  expect(keystrokeFromKeyEvent({ key: "Shift", modifiers: { ...mods, shift: true } })).toBeNull();
  expect(keystrokeFromKeyEvent({ key: "k", code: "KeyK", modifiers: { ...mods, shift: true } })).toBeNull();
});

test("physical key codes preserve punctuation, Shift chords, macOS Option chords, and navigation keys", () => {
  // Shifted punctuation must record as the unshifted US key plus shift (`shift+/` rather than `?`).
  expect(
    keystrokeFromKeyEvent(
      { key: "?", code: "Slash", modifiers: { ...mods, control: true, shift: true } },
      { apple: false },
    ),
  ).toBe("mod+shift+/");
  // macOS Option+K emits `˚` in event.key; physical code keeps `alt+k`.
  expect(
    keystrokeFromKeyEvent(
      { key: "˚", code: "KeyK", modifiers: { ...mods, alt: true } },
      { apple: true },
    ),
  ).toBe("alt+k");
  // Physical backquote and comma work across layouts.
  expect(
    keystrokeFromKeyEvent(
      { key: "`", code: "Backquote", modifiers: { ...mods, control: true } },
      { apple: true },
    ),
  ).toBe("ctrl+`");
  expect(
    keystrokeFromKeyEvent(
      { key: ",", code: "Comma", modifiers: { ...mods, platform: true } },
      { apple: true },
    ),
  ).toBe("mod+,");
  // Explicit Control on macOS stays `ctrl+g` instead of collapsing into `mod+g` (Cmd+G).
  expect(
    keystrokeFromKeyEvent(
      { key: "g", code: "KeyG", modifiers: { ...mods, control: true } },
      { apple: true },
    ),
  ).toBe("ctrl+g");
  // On Windows/Linux, Control is the primary `mod` modifier.
  expect(
    keystrokeFromKeyEvent(
      { key: "g", code: "KeyG", modifiers: { ...mods, control: true } },
      { apple: false },
    ),
  ).toBe("mod+g");
  // Navigation keys are supported when paired with a modifier.
  expect(
    keystrokeFromKeyEvent(
      { key: "Home", code: "Home", modifiers: { ...mods, alt: true } },
      { apple: false },
    ),
  ).toBe("alt+home");
});

test("platform reservation rules cover web browsers, macOS, Windows, and Linux", () => {
  // Web browser-reserved chords
  for (const chord of ["mod+n", "mod+w", "mod+t", "mod+r", "mod+l", "mod+tab", "mod+q"]) {
    expect(keystrokeReservedOn(chord, "web")).toBe("browser");
  }
  // Web-safe alternatives and app shortcuts
  for (const chord of ["alt+n", "alt+w", "mod+k", "mod+s", "mod+f", "ctrl+`", "ctrl+g"]) {
    expect(keystrokeReservedOn(chord, "web")).toBeNull();
  }
  // macOS system-reserved chords
  for (const chord of ["mod+q", "mod+h", "mod+alt+h", "mod+m", "ctrl+mod+f"]) {
    expect(keystrokeReservedOn(chord, "macos")).toBe("system");
  }
  expect(keystrokeReservedOn("mod+w", "macos")).toBeNull();
  expect(keystrokeReservedOn("mod+s", "macos")).toBeNull();
  // Windows & Linux system-reserved chords
  for (const os of ["windows", "linux"]) {
    for (const chord of ["mod+q", "ctrl+q", "alt+f4", "f11"]) {
      expect(keystrokeReservedOn(chord, os)).toBe("system");
    }
    expect(keystrokeReservedOn("mod+s", os)).toBeNull();
    expect(keystrokeReservedOn("mod+w", os)).toBeNull();
    expect(keystrokeReservedOn("ctrl+`", os)).toBeNull();
  }
});

test("stored keybindings remain backward compatible and preserve explicit ctrl vs mod", () => {
  expect(keystrokeFromBinding({ key: "b", ctrl: true, shift: true })).toBe("mod+shift+b");
  expect(keystrokeFromBinding({ key: "g", ctrl: false, control: true })).toBe("ctrl+g");
  const legacy = readKeybindingOverrides({
    "panel.toggleLeft": { key: "b", ctrl: true, shift: true },
    "editor.goToLine": { key: "g", ctrl: false, control: true },
  });
  expect(legacy).toEqual({
    "panel.toggleLeft": "mod+shift+b",
    "editor.goToLine": "ctrl+g",
  });
  // Conflict comparison treats ctrl == mod on Windows/Linux, distinct on macOS.
  expect(comparableKeystroke("ctrl+g", false)).toBe(comparableKeystroke("mod+g", false));
  expect(comparableKeystroke("ctrl+g", true)).not.toBe(comparableKeystroke("mod+g", true));
});

test("ProseMirror key conversion and focus-aware overFocused rules protect Markdown formatting and Terminal", () => {
  expect(nshKeystrokeToProseMirror("mod+s")).toBe("Mod-s");
  expect(nshKeystrokeToProseMirror("mod+shift+b")).toBe("Mod-Shift-b");
  expect(nshKeystrokeToProseMirror("ctrl+`")).toBe("Ctrl-`");
  expect(nshKeystrokeToProseMirror("mod+,")).toBe("Mod-,");

  try {
    terminalFocused.set(false);
    codeEditorFocused.set(false);
    markdownVisualFocused.set(true);
    // Mod+B stays Bold inside visual Markdown editor, while Mod+S still saves.
    expect(shortcutNeedsOverFocused("panel.toggleLeft", "mod+b")).toBe(false);
    expect(shortcutNeedsOverFocused("file.save", "mod+s")).toBe(true);
    expect(shortcutNeedsOverFocused("search.global", "mod+k")).toBe(true);
  } finally {
    terminalFocused.set(false);
    codeEditorFocused.set(false);
    markdownVisualFocused.set(false);
  }
});

test("splitKeyHintTokens separates modifier symbols and preserves multi-letter keys", () => {
  expect(splitKeyHintTokens("⌘K")).toEqual(["⌘", "K"]);
  expect(splitKeyHintTokens("⇧⌘B")).toEqual(["⇧", "⌘", "B"]);
  expect(splitKeyHintTokens("⌃⌥⇧⌘P")).toEqual(["⌃", "⌥", "⇧", "⌘", "P"]);
  expect(splitKeyHintTokens("⌘+")).toEqual(["⌘", "+"]);
  expect(splitKeyHintTokens("⌘Esc")).toEqual(["⌘", "Esc"]);
  expect(splitKeyHintTokens("↑↓")).toEqual(["↑", "↓"]);
  expect(splitKeyHintTokens("Esc")).toEqual(["Esc"]);
  expect(splitKeyHintTokens("Ctrl+K")).toEqual(["Ctrl", "+", "K"]);
  expect(splitKeyHintTokens("Ctrl++")).toEqual(["Ctrl", "+", "+"]);
  expect(splitKeyHintTokens("⌘ K")).toEqual(["⌘", "K"]);
  expect(splitKeyHintTokens("")).toEqual([]);

  expect(keyHintTokenGap(["⌘", "K"], 4)).toBe(4);
  expect(keyHintTokenGap(["⌘", "+"], 4)).toBe(4);
  expect(keyHintTokenGap(["Ctrl", "+", "K"], 4)).toBe(2);
});

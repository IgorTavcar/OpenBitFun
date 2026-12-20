// KeyboardEvent.code -> macOS virtual keycode (kVK_* in HIToolbox/Events.h).
export const MAC_KEYCODES = {
  PrintScreen: 0x7f,
  KeyA: 0x00, KeyS: 0x01, KeyD: 0x02, KeyF: 0x03, KeyH: 0x04, KeyG: 0x05, KeyZ: 0x06,
  KeyX: 0x07, KeyC: 0x08, KeyV: 0x09, IntlBackslash: 0x0a, KeyB: 0x0b, KeyQ: 0x0c,
  KeyW: 0x0d, KeyE: 0x0e, KeyR: 0x0f, KeyY: 0x10, KeyT: 0x11, Digit1: 0x12, Digit2: 0x13,
  Digit3: 0x14, Digit4: 0x15, Digit6: 0x16, Digit5: 0x17, Equal: 0x18, Digit9: 0x19,
  Digit7: 0x1a, Minus: 0x1b, Digit8: 0x1c, Digit0: 0x1d, BracketRight: 0x1e, KeyO: 0x1f,
  KeyU: 0x20, BracketLeft: 0x21, KeyI: 0x22, KeyP: 0x23, Enter: 0x24, KeyL: 0x25,
  KeyJ: 0x26, Quote: 0x27, KeyK: 0x28, Semicolon: 0x29, Backslash: 0x2a, Comma: 0x2b,
  Slash: 0x2c, KeyN: 0x2d, KeyM: 0x2e, Period: 0x2f, Tab: 0x30, Space: 0x31,
  Backquote: 0x32, Backspace: 0x33, Escape: 0x35, MetaRight: 0x36, MetaLeft: 0x37,
  ShiftLeft: 0x38, CapsLock: 0x39, AltLeft: 0x3a, ControlLeft: 0x3b, ShiftRight: 0x3c,
  AltRight: 0x3d, ControlRight: 0x3e, F17: 0x40, NumpadDecimal: 0x41, NumpadMultiply: 0x43,
  NumpadAdd: 0x45, NumLock: 0x47, AudioVolumeUp: 0x48, AudioVolumeDown: 0x49,
  AudioVolumeMute: 0x4a, NumpadDivide: 0x4b, NumpadEnter: 0x4c, NumpadSubtract: 0x4e,
  F18: 0x4f, F19: 0x50, NumpadEqual: 0x51, Numpad0: 0x52, Numpad1: 0x53, Numpad2: 0x54,
  Numpad3: 0x55, Numpad4: 0x56, Numpad5: 0x57, Numpad6: 0x58, Numpad7: 0x59, F20: 0x5a,
  Numpad8: 0x5b, Numpad9: 0x5c, F5: 0x60, F6: 0x61, F7: 0x62, F3: 0x63, F8: 0x64, F9: 0x65,
  F11: 0x67, F13: 0x69, F16: 0x6a, F14: 0x6b, F10: 0x6d, F12: 0x6f, F15: 0x71, Insert: 0x72,
  Home: 0x73, PageUp: 0x74, Delete: 0x75, F4: 0x76, End: 0x77, F2: 0x78, PageDown: 0x79,
  F1: 0x7a, ArrowLeft: 0x7b, ArrowRight: 0x7c, ArrowDown: 0x7d, ArrowUp: 0x7e,
};

export const KVK_SHIFT = MAC_KEYCODES.ShiftLeft;

// Positions of A…Z on the host. A layout can put letters on punctuation
// keys (e.g. V on Period in Dvorak), never on navigation or modifier keys.
export function shortcutLayout(values) {
  if (!Array.isArray(values) || values.length !== 26) return;
  const seen = new Set();
  for (const key of values) {
    if (key === null) continue;
    if (!Number.isInteger(key) || key < 0 || key > 0x32 || seen.has(key)
        || [MAC_KEYCODES.Enter, MAC_KEYCODES.Tab, MAC_KEYCODES.Space].includes(key)) return;
    seen.add(key);
  }
  return values.slice();
}

// Keys that move or leave rather than edit, named the same in `key` and `code`. Android
// Chrome with an IME (Samsung Keyboard and a Bluetooth keyboard) can send these with
// keyCode 229 and no `code`. (Editing keys also arrive as beforeinput, so they stay out.)
export const NAV_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown',
  'Escape', 'Tab',
]);

/** Prefer the physical key. Android can deliver hardware keys without a scan code. */
export function physicalCode(e) {
  if (e.code && MAC_KEYCODES[e.code] !== undefined) return e.code;
  if (NAV_KEYS.has(e.key)) return e.key;
  // A focused text field will also emit beforeinput. Outside the field there
  // is no second event, so preserve named keys and US-layout characters here.
  if ((e.code && e.code !== 'Unidentified') || !e.key || e.isComposing || e.keyCode === 229 ||
      e.target?.matches?.('input, textarea, [contenteditable]')) return e.code;
  if (Object.hasOwn(MAC_KEYCODES, e.key)) return e.key;
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) {
    return e.key + (e.location === 2 ? 'Right' : 'Left');
  }
  if (/^[a-z]$/i.test(e.key)) return 'Key' + e.key.toUpperCase();
  if (/^\d$/.test(e.key)) return 'Digit' + e.key;
  return e.key.length === 1 ? PLAIN[e.key] ?? SHIFTED[e.key] ?? e.code : e.code;
}

// US layout: characters reachable without Shift, and their Shift counterparts.
const PLAIN = {
  '`': 'Backquote', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
  '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash',
  ' ': 'Space', '\t': 'Tab', '\n': 'Enter',
};
const SHIFTED = {
  '~': 'Backquote', '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5',
  '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0', '_': 'Minus',
  '+': 'Equal', '{': 'BracketLeft', '}': 'BracketRight', '|': 'Backslash', ':': 'Semicolon',
  '"': 'Quote', '<': 'Comma', '>': 'Period', '?': 'Slash',
};
// iOS "smart punctuation" substitutions.
const SMART = { '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '.' };

/** Maps a typed character to a keycode (+ Shift) on a US layout, or undefined. */
export function charToKey(ch) {
  ch = SMART[ch] ?? ch;
  if (/^[a-z]$/.test(ch)) return { keycode: MAC_KEYCODES[`Key${ch.toUpperCase()}`], shift: false };
  if (/^[A-Z]$/.test(ch)) return { keycode: MAC_KEYCODES[`Key${ch}`], shift: true };
  if (/^[0-9]$/.test(ch)) return { keycode: MAC_KEYCODES[`Digit${ch}`], shift: false };
  if (PLAIN[ch]) return { keycode: MAC_KEYCODES[PLAIN[ch]], shift: false };
  if (SHIFTED[ch]) return { keycode: MAC_KEYCODES[SHIFTED[ch]], shift: true };
  return undefined;
}

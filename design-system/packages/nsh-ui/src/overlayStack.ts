import { keymap } from "nsh";

// LIFO Escape stack so Escape always dismisses only the topmost open modal,
// menu, drawer, or sheet — even when a focused `<FieldInput>`, `<Editor>`,
// `<RichEditor>`, or `<Terminal>` is beneath or inside it. Each entry owns its
// own `keymap.bind` handle so unmounting an earlier overlay while a later one
// stays open never tears down the shared Escape binding via owner cleanup.
interface EscapeEntry {
  onDismiss: () => void;
  unbind: (() => void) | null;
}
const escapeStack: EscapeEntry[] = [];

function dispatchTopEscape(): void {
  const top = escapeStack[escapeStack.length - 1];
  if (top) top.onDismiss();
}

/**
 * Registers an Escape-key dismiss handler on the topmost overlay stack and
 * returns an unregister callback. Call inside a mounted overlay/sheet/drawer
 * and pair with `cleanup(...)`.
 */
export function registerEscapeDismiss(onDismiss: () => void): () => void {
  let unbind: (() => void) | null = null;
  try {
    // "always" + "overFocused": a focused field, editor, or terminal must not
    // trap Escape while a modal, popover, or menu is open above it.
    unbind = keymap.bind("escape", dispatchTopEscape, { when: "always", overFocused: true });
  } catch {
    unbind = null;
  }
  const entry: EscapeEntry = { onDismiss, unbind };
  escapeStack.push(entry);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const idx = escapeStack.lastIndexOf(entry);
    if (idx >= 0) escapeStack.splice(idx, 1);
    const stop = entry.unbind;
    entry.unbind = null;
    stop?.();
  };
}

import { platform, type ContextMenuEvent, type Point, type PressEvent } from "nsh";
import { Haptics } from "nsh/mobile";
import { compactLayout } from "../theme";

/** Window within which a browser touch `contextmenu` event duplicates NSH's `onLongPress`. */
const CONTEXT_MENU_DEDUPE_MS = 350;

/**
 * Plays subtle tactile feedback on native mobile hosts; silently ignored on
 * desktop and web where haptics are unavailable.
 */
export function triggerTouchHaptic(kind: "light" | "medium" | "selection" = "medium"): void {
  if (platform.os !== "ios" && platform.os !== "android") return;
  try {
    if (kind === "selection") Haptics.selection();
    else Haptics.impact(kind);
  } catch {
    // Ignore on headless runtimes or devices without a haptic engine.
  }
}

/**
 * Pairs desktop right-click (`onContextMenu`) with touch hold (`onLongPress`)
 * while deduplicating back-to-back events when mobile Chromium fires both for
 * the same long press.
 */
export function createContextMenuTrigger(onOpen: (position: Point) => void): {
  onContextMenu: (event: ContextMenuEvent) => void;
  onLongPress: (event: PressEvent) => void;
} {
  let pending: { time: number; position?: Point; fromLongPress: boolean } | undefined;
  const openAt = (position: Point | undefined, fromLongPress: boolean, keyboard = false) => {
    const now = Date.now();
    // Only consume the other half of a hold. Pointer coordinates can drift
    // slightly while holding, but another click or a distant target is new.
    if (
      !keyboard && pending && pending.fromLongPress !== fromLongPress &&
      now - pending.time < CONTEXT_MENU_DEDUPE_MS &&
      (!pending.position || !position || Math.hypot(position.x - pending.position.x, position.y - pending.position.y) <= 8)
    ) {
      pending = undefined;
      return;
    }
    pending = keyboard ? undefined : { time: now, position, fromLongPress };
    if (fromLongPress) triggerTouchHaptic("medium");
    onOpen(position ?? { x: 0, y: 0 });
  };
  return {
    onContextMenu: event => openAt(event.pagePosition, false, event.pointerType === null),
    onLongPress: event => openAt(event?.pagePosition, true),
  };
}

/** Suppresses sticky CSS `:hover` fills on touch/compact viewports. */
export function touchAwareHoverStyle<T>(style: T): T | undefined {
  return compactLayout() ? undefined : style;
}

import { computed, effect, keymap } from "nsh";

type NavigationKey = "up" | "down" | "home" | "end";

/** NSH consumes a bound key before its handler runs. Install list navigation
 * only while the list's own field has focus, can navigate, and is outside IME composition. */
export function bindPickerNavigation(
  focused: () => boolean,
  composing: () => boolean,
  hasOptions: () => boolean,
  bindings: Partial<Record<NavigationKey, (event: { keystroke: string }) => void>>,
): void {
  const active = computed(() => focused() && !composing() && hasOptions());
  effect(() => active()
    ? keymap.bind(bindings, { when: "always", overFocused: true, repeat: true })
    : undefined);
}

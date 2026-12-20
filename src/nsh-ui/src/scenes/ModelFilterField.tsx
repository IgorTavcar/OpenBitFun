import { computed, effect, signal } from "nsh";
import { registerEscapeDismiss } from "../ui/overlays";
import { SearchField, type SearchFieldProps } from "../ui/primitives";

/** A focused model filter owns Escape until it has been cleared, including during IME composition. */
export function ModelFilterField(props: SearchFieldProps & { onEscapeActive?: (active: boolean) => void }) {
  const focused = signal(false);
  const composing = signal(false);
  const active = computed(() => focused() && Boolean(props.value || composing()));
  effect(() => {
    if (!active()) return;
    props.onEscapeActive?.(true);
    let clear: ReturnType<typeof setTimeout> | undefined;
    const unregister = registerEscapeDismiss(() => {
      if (composing() || clear !== undefined) return;
      // NSH web can also send Dialog.onCancel for this same key. Keep the
      // enclosing dialog's Escape handler suspended until dispatch finishes.
      clear = setTimeout(() => props.onChange(""), 0);
    });
    return () => {
      if (clear !== undefined) clearTimeout(clear);
      unregister();
      props.onEscapeActive?.(false);
    };
  });
  return <SearchField {...props}
    onFocus={() => focused.set(true)}
    onBlur={() => {
      focused.set(false);
      composing.set(false);
    }}
    onCompositionChange={value => composing.set(value)} />;
}

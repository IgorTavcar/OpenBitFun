// NativeUI cards on the native desktop: the runner embeds each card in an NSH
// engine of its own (`native/src/runner/genui_card.rs`, the native component
// `openbitfun.genui-card`). Where the runner has no nested engine view
// (Windows, Linux for now) `Backend.nativeCards()` is false and the shared UI
// shows the card's source with an explicit notice instead.

import { nativeComponent } from "nsh";
import { Backend } from "openbitfun/native";
import { installNativeCardHost, type NativeCardProps } from "../../../nsh-ui/src/nativeui/nativeCardHost";

interface CardEvents {
  ask: { text?: string };
  copy: { text?: string };
  state: { key?: string; value?: unknown };
  openUrl: { url?: string };
  error: { message?: string };
}

const GenuiCard = nativeComponent<Pick<NativeCardProps, "factory" | "theme" | "state">, CardEvents>(
  "openbitfun.genui-card",
  {
    props: ["factory", "theme", "state"],
    events: ["ask", "copy", "state", "openUrl", "error"],
  },
);

// Older NSH runtimes can load this module before the optional capability is
// exposed. Treat the capability as unavailable so a missing method cannot
// abort the root app before its main window is created.
const nativeCards = (Backend as typeof Backend & {
  nativeCards?: () => Promise<boolean>;
}).nativeCards;
if (typeof nativeCards === "function") {
  void nativeCards().then(
    available => {
      if (available) installNativeCardHost({ Card: props => <GenuiCard {...props} /> });
    },
    () => undefined,
  );
}

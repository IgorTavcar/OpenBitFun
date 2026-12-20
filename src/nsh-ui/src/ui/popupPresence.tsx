import { PopupPresence as SharedPopupPresence, type PopupPresenceProps } from "../../../../design-system/packages/nsh-ui/src/popupPresence";
import { compactLayout } from "../theme";

export { PopupOverlay, usePopupOpen, usePopupProgress } from "../../../../design-system/packages/nsh-ui/src/popupPresence";

export function PopupPresence<T>(props: Omit<PopupPresenceProps<T>, "compact">) {
  return <SharedPopupPresence<T> {...props} compact={compactLayout()} />;
}

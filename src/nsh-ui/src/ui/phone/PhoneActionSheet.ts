import { Haptics } from "nsh/mobile";
import { AlertDialog } from "nsh/base";
import { tr } from "../../i18n";
import { nativeIOSPhone } from "./phoneTokens";

export interface PhoneAction {
  id: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
}

/** Presents a system action sheet on phones and resolves the chosen action. */
export async function openPhoneActionSheet(
  title: string | undefined,
  actions: readonly PhoneAction[],
): Promise<boolean> {
  if (!nativeIOSPhone()) return false;
  const enabled = actions.filter(action => !action.disabled);
  if (enabled.length === 0) return true;
  const result = await AlertDialog.show({
    title,
    presentation: "actionSheet",
    closeOnBackdropPress: true,
    closeOnEscape: true,
    actions: [
      ...enabled.map(action => ({
        id: action.id,
        label: action.label,
        role: action.danger ? ("destructive" as const) : ("default" as const),
      })),
      { id: "cancel", label: tr("common.cancel"), role: "cancel" as const },
    ],
  });
  const selected = enabled.find(action => action.id === result.action);
  if (selected) {
    Haptics.selection();
    selected.onSelect?.();
  }
  return true;
}

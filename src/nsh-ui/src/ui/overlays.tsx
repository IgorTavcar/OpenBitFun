// Workspace labels, theme selection and native shell adapters for shared overlays.
import { Clipboard, effect, signal, type Point, type ViewStyle } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import {
  DropdownMenu as SharedDropdownMenu, ListRowContent as SharedListRowContent, popoverWidth as sharedPopoverWidth,
  type DropdownMenuItem, type DropdownMenuProps as SharedDropdownMenuProps, type ListRowContentProps,
} from "../../../../design-system/packages/nsh-ui/src/anchoredMenu";
import {
  ModalBody as SharedModalBody, ModalDialog as SharedModalDialog,
  ModalFooter as SharedModalFooter, ModalHeader as SharedModalHeader,
  type ModalBodyProps as SharedModalBodyProps, type ModalDialogProps as SharedModalDialogProps,
  type ModalFooterProps as SharedModalFooterProps, type ModalHeaderProps as SharedModalHeaderProps,
} from "../../../../design-system/packages/nsh-ui/src/modalDialog";
import { SelectDropdown as SharedSelectDropdown, type SelectDropdownProps as SharedSelectDropdownProps } from "../../../../design-system/packages/nsh-ui/src/selectDropdown";
import { ToastHost as SharedToastHost, pushToast } from "../../../../design-system/packages/nsh-ui/src/notifications";
import { overlayFrameStyle } from "../../../../design-system/packages/nsh-ui/src/surfaces";
import { tr } from "../i18n";
import { compactLayout, componentAppearance, componentFilterAppearance, controlHeight, designControlColors, inputFontSans, layout, palette, textLineHeight, touchSlop } from "../theme";
import { isHeadlessMotionSync } from "./motion";
import { openPhoneActionSheet } from "./phone/PhoneActionSheet";
import { nativeIOSPhone } from "./phone/phoneTokens";
import { TooltipBubble } from "./primitives";

export { registerEscapeDismiss } from "../../../../design-system/packages/nsh-ui/src/overlayStack";
export type { ModalSize } from "../../../../design-system/packages/nsh-ui/src/modalDialog";
export type { SelectDropdownOption, SelectDropdownSize, SelectDropdownVariant } from "../../../../design-system/packages/nsh-ui/src/selectDropdown";
export { DEFAULT_TOAST_DURATION_MS, FloatingNotice, dismissToast, pushToast,
  type FloatingNoticeProps, type ToastEntry, type ToastOptions, type ToastTone,
} from "../../../../design-system/packages/nsh-ui/src/notifications";
export type { DropdownMenuItem, ListRowContentProps } from "../../../../design-system/packages/nsh-ui/src/anchoredMenu";

export function popoverWidth(maxWidth?: number) {
  return sharedPopoverWidth(maxWidth, componentAppearance());
}

export function listRowTitleLineHeight(): number {
  return textLineHeight(13, 1.35);
}

export function listRowHoverBg(): string {
  return designControlColors()?.quietActionHover ?? palette().buttonSecondaryBg;
}

export function menuSurfaceStyle(): ViewStyle {
  return overlayFrameStyle("menu", componentAppearance());
}

export function ListRowContent(props: ListRowContentProps) {
  return <UiTheme.Provider value={componentAppearance()}>
    <SharedListRowContent {...props} />
  </UiTheme.Provider>;
}

export type ModalHeaderProps = Omit<SharedModalHeaderProps, "compact" | "closeHitSlop">;
export type ModalBodyProps = Omit<SharedModalBodyProps, "compact" | "scrollbarLabel">;
export type ModalFooterProps = Omit<SharedModalFooterProps, "compact">;
export type ModalDialogProps = Omit<SharedModalDialogProps, "compact" | "closeHitSlop" | "instantMotion" | "labels" | "notificationOptions">;

export function ModalHeader(props: ModalHeaderProps) {
  return <UiTheme.Provider value={componentAppearance()}>
    <SharedModalHeader {...props} compact={compactLayout()} closeHitSlop={touchSlop(controlHeight.sm)} />
  </UiTheme.Provider>;
}

export function ModalBody(props: ModalBodyProps) {
  return <UiTheme.Provider value={componentAppearance()}>
    <SharedModalBody {...props} compact={compactLayout()} scrollbarLabel={tr("common.verticalScrollbar")} />
  </UiTheme.Provider>;
}

export function ModalFooter(props: ModalFooterProps) {
  return <UiTheme.Provider value={componentAppearance()}>
    <SharedModalFooter {...props} compact={compactLayout()} />
  </UiTheme.Provider>;
}

export function ModalDialog(props: ModalDialogProps) {
  return <UiTheme.Provider value={componentAppearance()}>
    <SharedModalDialog {...props} compact={compactLayout()} instantMotion={isHeadlessMotionSync()}
      closeHitSlop={touchSlop(controlHeight.sm)}
      labels={{ scrollbar: tr("common.verticalScrollbar"), confirmDiscard: tr("common.escapeAgainToDiscard") }}
      notificationOptions={toastOptions} />
  </UiTheme.Provider>;
}

/** The workspace supplies localized labels and the system-owned presentation on iOS. */
export type DropdownMenuProps = Omit<SharedDropdownMenuProps,
  "compactItemHeight" | "presentation" | "instantMotion" | "confirmationLabels" | "renderTooltip" | "dangerPressed">;

export function DropdownMenu(props: DropdownMenuProps) {
  const nativePresented = signal(false);
  const useNativeSheet = () =>
    props.open && nativeIOSPhone() && !props.items.some(item => item.header || item.confirmDelete || item.keepOpenOnSelect);
  effect(() => {
    if (!useNativeSheet() || !props.open || props.anchor == null || nativePresented()) return;
    nativePresented.set(true);
    void openPhoneActionSheet(undefined, props.items).finally(() => {
      props.onClose();
      props.onExitComplete?.();
      nativePresented.set(false);
    });
  });
  return <UiTheme.Provider value={componentAppearance()}>
    <SharedDropdownMenu open={props.open && !useNativeSheet()} anchor={props.anchor} items={props.items}
      placement={props.placement} align={props.align} offset={props.offset} maxHeight={props.maxHeight}
      itemShape={props.itemShape} onClose={props.onClose} onExitComplete={props.onExitComplete}
      presentation={compactLayout() ? "sheet" : "popover"}
      compactItemHeight={compactLayout() ? layout.touchTarget : undefined} instantMotion={isHeadlessMotionSync()}
      confirmationLabels={{ cancel: tr("common.cancel"), confirm: tr("common.confirm") }}
      renderTooltip={text => <TooltipBubble text={text} />} dangerPressed={palette().dangerHoverBg} />
  </UiTheme.Provider>;
}

export interface ContextMenuOverlayProps {
  open: boolean;
  position: Point | null;
  items: ReadonlyArray<DropdownMenuItem>;
  itemShape?: DropdownMenuProps["itemShape"];
  onClose: () => void;
  onExitComplete?: () => void;
}

export function ContextMenuOverlay(props: ContextMenuOverlayProps) {
  return <DropdownMenu open={props.open && props.position !== null} anchor={props.position} items={props.items}
    itemShape={props.itemShape} maxHeight={400} offset={2} onClose={props.onClose} onExitComplete={props.onExitComplete} />;
}

export type SelectDropdownProps<T extends string = string> = Omit<SharedSelectDropdownProps<T>,
  "compactItemHeight" | "instantMotion" | "disabledOpacity" | "hitSlop" | "inputFont" | "labels"> & {
  surface?: "filter";
};

export function SelectDropdown<T extends string = string>(props: SelectDropdownProps<T>) {
  return <UiTheme.Provider value={props.surface === "filter" ? componentFilterAppearance() : componentAppearance()}>
    <SharedSelectDropdown {...props} compactItemHeight={compactLayout() ? layout.touchTarget : undefined}
      surfaceHeight={compactLayout() && props.surface === "filter" ? layout.phoneFieldHeight : undefined}
      instantMotion={isHeadlessMotionSync()} disabledOpacity={designControlColors()?.disabledOpacity}
      hitSlop={compactLayout() && props.surface === "filter" ? undefined : touchSlop(controlHeight[props.size ?? "md"])}
      inputFont={inputFontSans()}
      labels={{ selection: tr("common.selectEllipsis"), filter: tr("common.filter"),
        filterPlaceholder: tr("common.filter") + "…", empty: tr("common.noMatchingOptions") }} />
  </UiTheme.Provider>;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const result = await Clipboard.writeText(text).catch(() => "failed" as const);
  if (result !== "failed") return true;
  pushToast(tr("common.copyFailed"), "error");
  return false;
}

// The toast host can mount before the saved appearance and locale are restored.
const toastOptions = {
  get copyLabel() { return tr("common.copy"); },
  get copiedLabel() { return tr("common.copied"); },
  onCopy: copyTextToClipboard,
  get surfaceColor() { return palette().glassOverlayBg; },
};

/** Product labels and clipboard error handling for the shared notification stack. */
export function ToastHost(props: { inOverlay?: boolean; bottomOffset?: number } = {}) {
  return <UiTheme.Provider value={componentAppearance()}>
    <SharedToastHost {...toastOptions} inOverlay={props.inOverlay} bottomOffset={props.bottomOffset} compact={compactLayout()} />
  </UiTheme.Provider>;
}

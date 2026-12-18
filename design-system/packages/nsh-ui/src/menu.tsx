import type { GlyphArtwork } from "./appearance";
import { View, type JSX, type StyleProp, type ViewProps, type ViewStyle } from "nsh";
import { ContextMenu, Menu as NativeMenu, MenuItem as NativeMenuItem, MenuSeparator as NativeMenuSeparator, Submenu } from "nsh/base";
import { focusPaint, Glyph, sizeToken, space, TextLabel, textRecipe, token } from "./appearance";
import { Button } from "./controls";
import { MOTION_DURATION } from "./motion";
import { KeyHint } from "./selection";
import { overlayFrameStyle } from "./surfaces";
import { resolveTooltipElement } from "./tooltipBubble";

type Action = { id: string; label: string; icon?: GlyphArtwork; disabled?: boolean; shortcut?: string };
export type MenuEntry =
  | { id: string; separator: true }
  | (Action & { items: readonly MenuEntry[] })
  | (Action & { checked?: boolean; radio?: boolean; onSelect: () => void });

const menuSize = (name: string) => sizeToken(`overlay.menu.${name}`);
const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, gap: menuSize("itemGap") });

type RowProps = Pick<ViewProps, "ref" | "onLayout" | "onMouseEnter" | "tooltip" | "accessibilityHint" | "testID" | "style" |
  "activeStyle" | "hoverStyle" | "focusVisibleStyle"> & {
  label: string; children?: JSX.Element; selected?: boolean; highlighted?: boolean; disabled?: boolean;
  danger?: boolean; compact?: boolean; focusable?: boolean; hoverable?: boolean; onPress: () => void;
};

function PopupRow(props: RowProps & { role: "menuitem" | "option" }) {
  const hover = () => token(props.danger ? "color.status.danger.surface" : "color.selection.surface");
  return <View role={props.role} ref={node => { if (typeof props.ref === "function") props.ref(node); }}
    testID={props.testID} accessibilityLabel={props.label} accessibilityHint={props.accessibilityHint}
    accessibilityState={{ disabled: Boolean(props.disabled), selected: props.selected }} disabled={props.disabled}
    focusable={props.focusable} tooltip={resolveTooltipElement(props.tooltip)} onLayout={props.onLayout} onMouseEnter={props.onMouseEnter} onPress={props.onPress}
    style={[{ flexDirection: "row", alignItems: "center", minWidth: 0,
      minHeight: props.compact ? space(12) : menuSize("itemHeight"),
      paddingHorizontal: menuSize("itemPaddingInline"), paddingVertical: space(1),
      borderRadius: menuSize("itemRadius"), borderCurve: "continuous",
      backgroundColor: props.highlighted && !props.disabled ? hover() : "transparent",
      cursor: props.disabled ? "not-allowed" : "pointer", userSelect: "none",
      transitionProperty: "background-color, transform", transitionDuration: MOTION_DURATION.fast,
      transitionTimingFunction: "linear",
    }, props.style]}
    disabledStyle={{ opacity: 0.45 }}
    hoverStyle={props.hoverable === false ? undefined : (props.hoverStyle ?? { backgroundColor: props.disabled ? "transparent" : hover() })}
    activeStyle={props.activeStyle ?? { backgroundColor: token("color.action.neutral.surfacePressed") }}
    focusVisibleStyle={props.focusVisibleStyle ?? focusPaint(-1)}>
    {props.children ?? <TextLabel tone={props.danger ? "danger" : "default"} size={sizeToken("type.label.md.fontSize")}>{props.label}</TextLabel>}
  </View>;
}

export function MenuItem(props: RowProps) { return <PopupRow {...props} role="menuitem" />; }
export function ListboxOption(props: RowProps) { return <PopupRow {...props} role="option" />; }

export function MenuList(props: Pick<ViewProps, "style" | "ref" | "onKeyDown" | "onLayout" | "focusable" | "accessibilityActiveDescendant"> & {
  label?: string; children?: JSX.Element; framed?: boolean;
}) {
  return <View role="menu" ref={node => { if (typeof props.ref === "function") props.ref(node); }}
    accessibilityLabel={props.label} accessibilityActiveDescendant={props.accessibilityActiveDescendant}
    onKeyDown={props.onKeyDown} onLayout={props.onLayout} focusable={props.focusable}
    style={[props.framed ? menuStyle() : { minWidth: 0, gap: menuSize("rowGap") }, props.style]}>{props.children}</View>;
}

export function MenuSection(props: { onLayout?: ViewProps["onLayout"]; label?: string; children?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View role="group" accessibilityLabel={props.label} onLayout={props.onLayout} style={[{ minWidth: 0, gap: menuSize("rowGap") }, props.style]}>
    <If when={props.label}>{label => <View style={{ minHeight: menuSize("headingHeight"), justifyContent: "center",
      paddingHorizontal: menuSize("headingPaddingInline"), pointerEvents: "none" }}>
      <TextLabel tone="muted" style={[textRecipe("type.label.xs"), { numberOfLines: 1, textOverflow: "ellipsis" }]}>{label()}</TextLabel>
    </View>}</If>
    {props.children}
  </View>;
}

export function ListboxGroup(props: Parameters<typeof MenuSection>[0]) { return <MenuSection {...props} />; }

export function ListboxEmpty(props: { label: string }) {
  return <View accessibilityLiveRegion="polite" style={{ alignItems: "center", paddingHorizontal: space(3), paddingVertical: space(4) }}>
    <TextLabel tone="muted" size={12} style={{ textAlign: "center" }}>{props.label}</TextLabel>
  </View>;
}

export function MenuSeparator(props: { style?: StyleProp<ViewStyle> } = {}) {
  return <NativeMenuSeparator style={[{ height: 1, marginVertical: menuSize("sectionGap") / 2, marginHorizontal: menuSize("itemPaddingInline"),
    backgroundColor: token("color.border.subtle") }, props.style]} />;
}

export function MenuConfirmItem(props: { label?: string; cancelLabel: string; confirmLabel: string;
  cancelAccessibilityLabel?: string; confirmAccessibilityLabel?: string; confirmTestID?: string;
  onCancel: () => void; onConfirm: () => void; compact?: boolean; minHeight?: number }) {
  const rowHeight = () => props.minHeight ?? (props.compact ? space(12) : menuSize("itemHeight"));
  const buttonHeight = () => props.compact ? space(8) : space(6);
  return <View accessibilityLabel={props.label} style={{ flexDirection: "row", alignItems: "center", minWidth: 0,
    minHeight: rowHeight(), paddingHorizontal: space(1), paddingVertical: 3,
    gap: space(1), borderRadius: menuSize("itemRadius"), borderCurve: "continuous",
    backgroundColor: token("color.status.danger.surface") }}>
    <Button label={props.cancelLabel} accessibilityLabel={props.cancelAccessibilityLabel} buttonRef={node => node?.focus()}
      onPress={props.onCancel} size="xs" pill={false} variant="quiet" labelBehavior="static"
      style={{ flexGrow: 1, flexShrink: 1, width: "auto", minWidth: 0, minHeight: buttonHeight(),
        borderRadius: sizeToken("radius.xs"), paddingHorizontal: space(2) }} />
    <View style={{ width: 1, height: sizeToken("control.icon.sizeSm"), backgroundColor: token("color.border.subtle") }} />
    <Button label={props.confirmLabel} accessibilityLabel={props.confirmAccessibilityLabel} testID={props.confirmTestID} onPress={props.onConfirm}
      size="xs" pill={false} variant="outline" tone="danger" labelBehavior="static"
      style={{ flexGrow: 1, flexShrink: 1, width: "auto", minWidth: 0, minHeight: buttonHeight(),
        borderRadius: sizeToken("radius.xs"), paddingHorizontal: space(2) }} />
  </View>;
}

const menuStyle = () => ({ ...overlayFrameStyle("menu"), minWidth: menuSize("inlineSize"), maxHeight: menuSize("maxBlockSize"),
  padding: menuSize("surfacePadding"), gap: menuSize("rowGap") });

function MenuContent(props: { entry: Action; arrow?: boolean }) {
  return <View style={[row(), { flex: 1, paddingHorizontal: menuSize("itemPaddingInline"), minWidth: 0 }]}>
    <If when={props.entry.icon}>{paths => <Glyph paths={paths()} size={menuSize("itemIconSize")} tone="secondary" />}</If>
    <TextLabel size={13} style={{ flex: 1, minWidth: 0, userSelect: "none" }}>{props.entry.label}</TextLabel>
    <If when={props.entry.shortcut}>{shortcut => <KeyHint label={shortcut()} />}</If>
    <If when={props.arrow}><Glyph paths="chevron-right" size={14} tone="muted" /></If>
  </View>;
}

function MenuRows(props: { items: readonly MenuEntry[] }) {
  return <Each of={props.items} key={entry => entry.id}>{entry => {
    const item = entry();
    const itemStyle = { ...row(), minHeight: menuSize("itemHeight"), minWidth: 0, borderRadius: menuSize("itemRadius") };
    if ("separator" in item) return <MenuSeparator />;
    if ("items" in item) return <Submenu trigger={<NativeMenuItem style={itemStyle} disabled={item.disabled}
      accessibilityLabel={item.label} hoverStyle={{ backgroundColor: token("color.selection.surface") }}>
      <MenuContent entry={item} arrow />
    </NativeMenuItem>}><MenuRows items={item.items} /></Submenu>;
    return <NativeMenuItem style={itemStyle} accessibilityLabel={item.label} onSelect={item.onSelect} disabled={item.disabled}
      role={item.radio ? "menuitemradio" : undefined}
      checked={item.checked} indicator={<Glyph paths="check-line" size={14} tone="accent" />}
      disabledStyle={{ opacity: 0.55 }} hoverStyle={{ backgroundColor: token("color.selection.surface") }}
      focusVisibleStyle={{ outlineColor: token("color.focus.ring"), outlineWidth: 2 }}>
      <MenuContent entry={item} />
    </NativeMenuItem>;
  }}</Each>;
}

export function MenuPopover(props: {
  label: string; trigger: JSX.Element; context?: boolean; placement?: "top" | "bottom";
  open?: boolean; onOpenChange?: (open: boolean) => void; children?: JSX.Element;
}) {
  return <If when={props.context} else={<NativeMenu accessibilityLabel={props.label} trigger={props.trigger} popupStyle={menuStyle()}
    placement={props.placement} open={props.open} onOpenChange={event => props.onOpenChange?.(event.open)}>{props.children}</NativeMenu>}>
    <ContextMenu accessibilityLabel={props.label} trigger={props.trigger} popupStyle={menuStyle()}
      open={props.open} onOpenChange={event => props.onOpenChange?.(event.open)}>{props.children}</ContextMenu>
  </If>;
}

export function Menu(props: Omit<Parameters<typeof MenuPopover>[0], "children"> & { items: readonly MenuEntry[] }) {
  return <MenuPopover {...props}><MenuRows items={props.items} /></MenuPopover>;
}

export const MenuSurface = Menu;

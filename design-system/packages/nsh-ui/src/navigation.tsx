import { cleanup, computed, PanResponder, reduceMotion, signal, View, type JSX, type Point, type StyleProp, type TextStyle, type ViewProps, type ViewRef, type ViewStyle } from "nsh";
import { ResizablePanel, ResizablePanelGroup, Tab, Tabs, Toolbar as NativeToolbar,
  ToolbarGroup as NativeToolbarGroup, ToolbarSeparator as NativeToolbarSeparator } from "nsh/base";
import { focusPaint, lineBoxHeight, sizeToken, space, TextLabel, token, useAppearance, type UiAppearance } from "./appearance";
import { NumberBadge, ScrollArea } from "./content";
import { IconButton } from "./controls";
import { ControlBackground } from "./fieldSurface";
import { MOTION_DURATION } from "./motion";
import { resolveTooltipElement } from "./tooltipBubble";

const navigationSize = (name: string) => sizeToken(`layout.navigationPanel.${name}`);

export function NavigationLabel(props: { children?: JSX.Element; selected?: boolean; muted?: boolean;
  weight?: TextStyle["fontWeight"]; testID?: string }) {
  const size = () => {
    const base = sizeToken("type.label.md.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  return <TextLabel testID={props.testID} tone={props.muted ? "muted" : undefined} size={size()}
    lineHeight={Math.round(size() * sizeToken("type.label.md.lineHeight"))}
    weight={props.weight ?? sizeToken(props.selected ? "type.label.selected.fontWeight" : "type.label.md.fontWeight")}
    style={{ flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis", userSelect: "none" }}>
    {props.children}
  </TextLabel>;
}

export function NavigationHeading(props: { label: string; actions?: JSX.Element; onContextMenu?: ViewProps["onContextMenu"]; onLongPress?: ViewProps["onLongPress"] }) {
  const size = () => {
    const base = sizeToken("type.label.xs.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  return <View onContextMenu={props.onContextMenu} onLongPress={props.onLongPress} style={{ flexDirection: "row", alignItems: "center", minWidth: 0,
    minHeight: navigationSize("headingHeight"), gap: navigationSize("headingGap"), paddingHorizontal: navigationSize("headingPaddingInline") }}>
    <TextLabel heading={2} size={size()} lineHeight={Math.round(size() * sizeToken("type.label.xs.lineHeight"))}
      weight={sizeToken("type.label.xs.fontWeight")}
      style={{ color: token("color.content.caption"), flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis", userSelect: "none" }}>
      {props.label}
    </TextLabel>
    {props.actions}
  </View>;
}

export function NavigationItem(props: {
  label: string;
  variant?: "search";
  selected?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  testID?: string;
  height?: number;
  surfaceHeight?: number;
  indent?: number;
  leadingSize?: number;
  style?: StyleProp<ViewStyle>;
  pressRef?: (node: ViewRef | null) => void;
  tooltip?: ViewProps["tooltip"];
  onPress: () => void;
  onLongPress?: ViewProps["onLongPress"];
  onHover?: (hovered: boolean) => void;
  onContextMenu?: ViewProps["onContextMenu"];
  leading?: JSX.Element;
  children?: JSX.Element;
  endContent?: JSX.Element;
  actions?: JSX.Element;
}) {
  const disabled = () => props.disabled || Boolean(props.disabledReason);
  const search = () => props.variant === "search";
  const radius = () => search() ? sizeToken("radius.pill") : navigationSize("itemRadius");
  const resting = () => props.selected ? token("color.selection.surface") : "transparent";
  const size = () => props.leadingSize ?? (search() ? sizeToken("control.iconButton.xsSize") : navigationSize("itemIconSize"));
  const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, gap: navigationSize("itemGap"), minWidth: 0 });
  return <View onMouseEnter={props.onHover ? () => props.onHover?.(true) : undefined}
    onMouseLeave={props.onHover ? () => props.onHover?.(false) : undefined}
    onContextMenu={props.onContextMenu}
    style={[{
      ...row(), minHeight: props.height ?? (search() ? navigationSize("itemHeight") + space(1) : navigationSize("itemHeight")),
      borderRadius: radius(),
      borderCurve: "continuous", backgroundColor: props.surfaceHeight ? "transparent" : resting(),
      paddingLeft: navigationSize("itemPaddingInline") + (props.indent ?? 0), paddingRight: navigationSize("itemPaddingInline"),
      outlineWidth: search() ? 1 : undefined, outlineOffset: -1,
      outlineColor: search() ? token("color.border.subtle") : undefined,
    }, props.style]}
    hoverStyle={disabled() || props.selected || props.surfaceHeight ? undefined : { backgroundColor: token("color.action.neutral.surface") }}
    activeStyle={disabled() || props.selected ? undefined : { backgroundColor: token("color.action.neutral.surfacePressed") }}>
    <If when={props.selected ? props.surfaceHeight : undefined}>{height =>
      <ControlBackground maxHeight={height()} style={{ borderRadius: radius(), backgroundColor: resting() }} />
    }</If>
    <View ref={node => props.pressRef?.(node)} role="button" testID={props.testID} accessibilityLabel={props.label} accessibilityHint={props.disabledReason}
      accessibilityState={{ disabled: disabled(), selected: props.expanded === undefined ? Boolean(props.selected) : undefined, expanded: props.expanded }}
      disabled={disabled()} tooltip={resolveTooltipElement(props.tooltip)} onPress={disabled() ? undefined : props.onPress}
      onLongPress={props.onLongPress}
      focusVisibleStyle={{ outlineWidth: 2, outlineColor: token("color.focus.ring"), outlineOffset: -1 }}
      style={{ ...row(), alignSelf: "stretch", flex: 1, borderRadius: radius(),
        cursor: disabled() ? "default" : search() ? "text" : "pointer", userSelect: "none" }}>
      <If when={props.leading != null}>
        <View style={{ width: size(), height: size(), alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
          {props.leading}
        </View>
      </If>
      <If when={props.children != null} else={<NavigationLabel selected={props.selected} muted={disabled()}>{props.label}</NavigationLabel>}>
        {props.children}
      </If>
      {props.endContent}
    </View>
    {props.actions}
  </View>;
}

export function NavigationPanel(props: { label: string; header?: JSX.Element; children?: JSX.Element; footer?: JSX.Element;
  width?: number; scroll?: boolean; style?: StyleProp<ViewStyle>; bodyStyle?: StyleProp<ViewStyle>;
  footerStyle?: StyleProp<ViewStyle>; testID?: string }) {
  return <View role="navigation" accessibilityLabel={props.label} testID={props.testID}
    style={[{ width: props.width ?? navigationSize("inlineSize"), minHeight: 0, minWidth: 0,
      padding: navigationSize("surfacePadding"), gap: navigationSize("sectionGap"), backgroundColor: token("color.surface.panel"),
    }, props.style]}>
    <If when={props.header != null}><NavigationPanelHeader>{props.header}</NavigationPanelHeader></If>
    <NavigationPanelBody scroll={props.scroll} contentStyle={props.bodyStyle}>{props.children}</NavigationPanelBody>
    <If when={props.footer != null}><NavigationPanelFooter style={props.footerStyle}>{props.footer}</NavigationPanelFooter></If>
  </View>;
}

export const NavigationPanelItem = NavigationItem;

export function NavigationPanelHeader(props: { children?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ minWidth: 0, flexShrink: 0 }, props.style]}>{props.children}</View>;
}

export function NavigationPanelContent(props: { children?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ minWidth: 0, minHeight: 0, gap: navigationSize("contentGap") }, props.style]}>{props.children}</View>;
}

export function NavigationPanelBody(props: { scroll?: boolean; children?: JSX.Element; style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle> }) {
  const frame = { flex: 1, minHeight: 0, minWidth: 0 };
  return <If when={props.scroll !== false}
    else={<NavigationPanelContent style={[frame, props.contentStyle, props.style]}>{props.children}</NavigationPanelContent>}>
    <ScrollArea style={[frame, props.style]} scrollbarVisibility="hover">
      <NavigationPanelContent style={props.contentStyle}>{props.children}</NavigationPanelContent>
    </ScrollArea>
  </If>;
}

export function NavigationPanelFooter(props: { children?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ minHeight: navigationSize("footerHeight"), flexDirection: "row", alignItems: "center",
    paddingHorizontal: navigationSize("footerPadding"), gap: navigationSize("sectionGap") }, props.style]}>{props.children}</View>;
}

export interface DocumentTab {
  id: string;
  label: string;
  closeLabel: string;
  labelTestID?: string;
  leading?: JSX.Element;
  trailing?: JSX.Element;
}

export interface DocumentTabFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TabSelectionIndicator {
  ready: () => boolean;
  recordFrame: (id: string, frame: DocumentTabFrame) => void;
  view: JSX.Element;
}

/** Returns an `onMouseUp` handler that invokes `action` on middle mouse button release. */
export function onMiddleClick(action: () => void): NonNullable<ViewProps["onMouseUp"]> {
  return event => {
    if (event.button === "middle") action();
  };
}

export function DocumentTabTrigger(props: Pick<ViewProps, "onPress" | "onLongPress" | "onMouseUp" | "tooltip" | "style" | "activeStyle" | "focusVisibleStyle"> & {
  label: string; selected: boolean; children?: JSX.Element;
}) {
  return <View role="tab" accessibilityLabel={props.label} accessibilityState={{ selected: props.selected }}
    onPress={props.onPress} onLongPress={props.onLongPress} onMouseUp={props.onMouseUp} tooltip={resolveTooltipElement(props.tooltip)} activeStyle={props.activeStyle}
    focusVisibleStyle={props.focusVisibleStyle ?? focusPaint()}
    style={[{ flexDirection: "row", alignItems: "center", minWidth: 0, flexShrink: 1, cursor: "pointer",
      userSelect: "none", borderCurve: "continuous", borderRadius: sizeToken("control.tabGroup.itemRadius") }, props.style]}>
    {props.children}
  </View>;
}

// Row tabs share the canvas toolbar's neutral fill. Reserve the stronger
// of the two fills for the selection so it remains distinct during hover.
function tabFill(row: boolean, active: boolean, appearance: UiAppearance = useAppearance()) {
  if (row) return token(active ? "color.action.neutral.surfaceHover" : "color.surface.subtle", appearance);
  return token(active ? "color.surface.chrome" : "color.action.neutral.surface", appearance);
}

/** Rows align titles to a common leading edge. Pills center their contents.
 * Both reserve the close target even before hover so titles never move. */
export function DocumentTabs(props: {
  label: string;
  items: readonly DocumentTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onContextMenu?: (id: string, position: Point) => void;
  onTabLayout?: (id: string, frame: DocumentTabFrame) => void;
  selectionIndicator?: TabSelectionIndicator;
  activeAppearance?: UiAppearance;
  trailingAction?: JSX.Element;
  tabWidth?: number;
  shape?: "pill" | "row";
}) {
  const size = () => sizeToken("control.tabGroup.itemHeightSm");
  const labelSize = () => {
    const base = sizeToken("type.label.sm.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  const labelLine = () => Math.round(labelSize() * sizeToken("type.label.sm.lineHeight"));
  const tabHeight = () => Math.max(size(), lineBoxHeight(labelLine()));
  const resolvedTabWidth = () => props.tabWidth ?? size() * 6;
  const inset = () => sizeToken("control.tabGroup.itemPaddingInlineSm");
  const actionSize = () => sizeToken("control.tabGroup.itemActionSize");
  const actionInset = () => sizeToken("control.tabGroup.itemActionInset");
  const closeIconSize = () => sizeToken("control.icon.sizeXs");
  const row = () => props.shape === "row";
  // Short row titles shrink to fit. Once the strip compresses below the row
  // floor all tabs have the same width for scroll positioning.
  const tabSizing = () => row()
    ? { minWidth: Math.min(Math.round(size() * 4.5), resolvedTabWidth()), maxWidth: resolvedTabWidth() }
    : { width: resolvedTabWidth() };
  // Balance row tabs with a leading icon against the opposite close button:
  // space(2) (8px) matches the 12px xmark centered inside the 20px close button
  // (4px actionInset + 4px inner margin).
  const rowLeadingInset = (hasLeading: boolean) => (hasLeading ? space(2) : inset());
  const closeInset = () => Math.max(inset(), actionSize() + actionInset() + (row() ? space(1) : 0));
  const tabRadius = () => sizeToken(row() ? "radius.md" : "radius.pill");
  const activeAppearance = () => props.activeAppearance ?? useAppearance();
  const hoveredId = signal<string | null>(null);
  const highlighted = (id: string) => props.activeId === id || hoveredId() === id;
  return <Tabs orientation="horizontal" accessibilityLabel={props.label} style={{
    position: props.selectionIndicator ? "relative" : undefined,
    flexDirection: "row", alignItems: "center", gap: space(1) / 2, flexShrink: 0,
  }}>
    {props.selectionIndicator?.view}
    <Each of={props.items} key={item => item.id}>{(item, index) => {
      const id = item().id;
      const active = () => props.activeId === id;
      const showClose = () => highlighted(id);
      const capsuleReady = () => Boolean(props.selectionIndicator?.ready());
      const clearHover = () => {
        if (hoveredId() === id) hoveredId.set(null);
      };
      const showDivider = () => {
        const previous = props.items[index() - 1];
        return previous !== undefined && !highlighted(previous.id) && !highlighted(id);
      };
      cleanup(clearHover);
      return <>
        <If when={index() > 0}>
          <View testID={`${id}-divider`} accessibilityElementsHidden style={{
            width: sizeToken("border.width.default"), height: space(4), flexShrink: 0,
            backgroundColor: token("color.border.subtle"), opacity: showDivider() ? 1 : 0, pointerEvents: "none",
          }} />
        </If>
        <View testID={`${id}-surface`} onMouseEnter={() => hoveredId.set(id)} onMouseLeave={clearHover}
          onMouseUp={onMiddleClick(() => props.onClose(id))}
          onContextMenu={props.onContextMenu ? event => props.onContextMenu?.(id, event.pagePosition) : undefined}
          onLayout={props.selectionIndicator || props.onTabLayout ? event => {
            const frame: DocumentTabFrame = {
              x: event.bounds.origin.x, y: event.bounds.origin.y,
              width: event.bounds.size.width, height: event.bounds.size.height,
            };
            props.selectionIndicator?.recordFrame(id, frame);
            props.onTabLayout?.(id, frame);
          } : undefined}
          style={{
            position: "relative", flexDirection: "row", alignItems: "center",
            ...tabSizing(), height: tabHeight(),
            borderRadius: tabRadius(), borderCurve: "continuous",
            backgroundColor: active() && !capsuleReady() ? tabFill(row(), true, activeAppearance()) : "transparent",
            flexShrink: 0,
          }}
          hoverStyle={active() ? undefined : { backgroundColor: tabFill(row(), false) }}>
          <Tab selected={active()} testID={id} accessibilityLabel={item().label}
            tooltip={resolveTooltipElement(item().label)} onPress={() => props.onSelect(id)} focusVisibleStyle={focusPaint()}
            style={{ position: "relative", flexGrow: 1, flexShrink: 1, minWidth: 0, height: "100%", flexDirection: "row",
              borderRadius: tabRadius(), cursor: "pointer" }}>
            <View
              onLongPress={props.onContextMenu ? event => props.onContextMenu?.(id, event?.pagePosition ?? { x: 0, y: 0 }) : undefined}
              style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, height: "100%",
                paddingLeft: row() ? rowLeadingInset(item().leading != null) : closeInset(), paddingRight: closeInset(),
                flexDirection: "row", alignItems: "center", justifyContent: row() ? "flex-start" : "center",
                gap: sizeToken("control.tabGroup.itemGap") }}>
              <If when={item().leading != null}>
                <View testID={`${id}-leading`} style={{ flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                  {item().leading}
                </View>
              </If>
              <TextLabel testID={item().labelTestID} size={labelSize()} lineHeight={labelLine()}
                tone={active() ? undefined : "secondary"} weight="500"
                style={{
                  color: active() ? token("color.content.primary", activeAppearance()) : token("color.content.secondary"),
                  flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis", userSelect: "none",
                }}>
                {item().label}
              </TextLabel>
              <If when={item().trailing != null}>
                <View style={{ flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                  {item().trailing}
                </View>
              </If>
            </View>
          </Tab>
          <View style={{
            position: "absolute", top: (tabHeight() - actionSize()) / 2, right: actionInset(),
            width: actionSize(), height: actionSize(),
            alignItems: "center", justifyContent: "center",
            opacity: showClose() ? 1 : 0,
            pointerEvents: showClose() ? "auto" : "none",
          }}>
            <IconButton label={item().closeLabel} name="xmark"
              size={actionSize()} iconSize={closeIconSize()} shape="circle"
              iconColor={active() && props.activeAppearance ? token("color.content.secondary", props.activeAppearance) : undefined}
              hoverStyle={active() && props.activeAppearance ? { backgroundColor: token("color.action.neutral.surfaceHover", props.activeAppearance) } : undefined}
              activeStyle={active() && props.activeAppearance ? { backgroundColor: token("color.action.neutral.surfacePressed", props.activeAppearance) } : undefined}
              testID={`${id}-close`} onPress={() => props.onClose(id)} />
          </View>
        </View>
      </>;
    }}</Each>
    <If when={props.trailingAction != null}>
      <View style={{ flexShrink: 0, marginLeft: space(1) / 2 }}>{props.trailingAction}</View>
    </If>
  </Tabs>;
}

export interface PillTabItem {
  id: string;
  label: string;
  accessibilityLabel?: string;
  icon?: (active: boolean, hovered: boolean) => JSX.Element;
  tooltip?: string | JSX.Element;
}

/**
 * Shared Apple-grade borderless pill tab bar used by inspector panels and tool strips.
 * Supports adaptive `compactInactive` mode where the active tab shows icon + label
 * while inactive tabs smoothly collapse to icon-only pills with tooltips.
 */
export function PillTabs(props: {
  label?: string;
  items: readonly PillTabItem[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
  size?: "sm" | "md";
  /** Match the height, typography and corners of an adjacent document strip. */
  shape?: "pill" | "row";
  compactInactive?: boolean;
  role?: "tablist";
  selectionIndicator?: TabSelectionIndicator;
  activeAppearance?: UiAppearance;
  style?: StyleProp<ViewStyle>;
}) {
  const row = () => props.shape === "row";
  const tabHeight = () => Math.max(row() ? sizeToken("control.tabGroup.itemHeightSm") : props.size === "md" ? 34 : 26,
    lineBoxHeight(labelLine()));
  const tabRadius = () => sizeToken(row() ? "radius.md" : "radius.pill");
  const labelSize = () => {
    const base = sizeToken(row() || props.size === "md" ? "type.label.md.fontSize" : "type.label.sm.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  const labelLine = () => Math.round(labelSize() * sizeToken("type.label.md.lineHeight"));
  const activeAppearance = () => props.activeAppearance ?? useAppearance();
  return <View role={props.role ?? "tablist"} accessibilityLabel={props.label} style={[{
    position: "relative", flexDirection: "row", alignItems: "center",
    gap: space(1) / 2, flexShrink: 0,
  }, props.style]}>
    {props.selectionIndicator?.view}
    <Each of={props.items} key={item => item.id}>{item => {
      const hovered = signal(false);
      const active = () => props.activeId === item().id;
      const showLabel = () => !props.compactInactive || active();
      const capsuleReady = () => Boolean(props.selectionIndicator?.ready());
      return <View
        role="tab"
        accessibilityLabel={item().accessibilityLabel ?? item().label}
        accessibilityState={{ selected: active() }}
        tooltip={resolveTooltipElement(!showLabel() ? (item().tooltip ?? item().label) : undefined)}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onMouseUp={props.onClose ? onMiddleClick(() => props.onClose?.(item().id)) : undefined}
        onPress={() => props.onSelect(item().id)}
        onLayout={props.selectionIndicator ? event => props.selectionIndicator?.recordFrame(item().id, {
          x: event.bounds.origin.x, y: event.bounds.origin.y,
          width: event.bounds.size.width, height: event.bounds.size.height,
        }) : undefined}
        style={{
          position: "relative", flexDirection: "row", alignItems: "center", justifyContent: "center",
          gap: space(1), height: tabHeight(), minWidth: showLabel() ? undefined : tabHeight(),
          flexShrink: 0,
          paddingHorizontal: showLabel() ? space(2) : space(1),
          borderRadius: tabRadius(), borderCurve: "continuous",
          backgroundColor: active()
            ? capsuleReady()
              ? "transparent"
              : tabFill(row(), true, activeAppearance())
            : hovered()
              ? tabFill(row(), false)
              : "transparent",
          cursor: "pointer", userSelect: "none",
          transitionProperty: "background-color, transform",
          transitionDuration: MOTION_DURATION.fast,
          transitionTimingFunction: "linear",
        }}
        activeStyle={{ transform: [{ scale: 0.97 }] }}
        focusVisibleStyle={focusPaint()}
      >
        <If when={Boolean(item().icon)}>{item().icon?.(active(), hovered())}</If>
        <If when={showLabel()}>
          <TextLabel size={labelSize()} lineHeight={labelLine()} tone={active() ? undefined : "secondary"}
            weight="500"
            style={{
              color: active() ? token("color.content.primary", activeAppearance()) : token("color.content.secondary"),
              minWidth: 0, flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis", userSelect: "none",
            }}>
            {item().label}
          </TextLabel>
        </If>
      </View>;
    }}</Each>
  </View>;
}

export function NavigationPanelSection(props: { title?: string; actions?: JSX.Element; children?: JSX.Element }) {
  return <View role="group" accessibilityLabel={props.title} style={{ gap: navigationSize("sectionGap") }}>
    <If when={props.title}>{title => <NavigationHeading label={title()} actions={props.actions} />}</If>
    {props.children}
  </View>;
}

export function NavigationPanelSeparator() {
  return <View accessibilityElementsHidden style={{ height: 1, backgroundColor: token("color.border.subtle") }} />;
}

export function Toolbar(props: { label?: string; leading?: JSX.Element; center?: JSX.Element; trailing?: JSX.Element;
  children?: JSX.Element; leadingOverflow?: "visible" | "scroll"; size?: "sm" | "md"; bordered?: boolean; disabled?: boolean;
  style?: StyleProp<ViewStyle>; testID?: string }) {
  const md = () => props.size !== "sm";
  const metric = (name: string) => sizeToken(`layout.toolbar.${name}`);
  return <NativeToolbar testID={props.testID} accessibilityLabel={props.label} disabled={props.disabled} style={[{
    display: "grid", gridTemplateColumns: props.center != null ? "minmax(0, 1fr) auto minmax(0, 1fr)" : "minmax(0, 1fr) auto",
    width: "100%", minWidth: 0, alignItems: "center", columnGap: metric("contentGap"),
    minHeight: metric(md() ? "mdHeight" : "smHeight"), paddingLeft: metric(md() ? "mdPaddingInlineStart" : "smPaddingInline"),
    paddingRight: metric(md() ? "mdPaddingInlineEnd" : "smPaddingInline"), paddingTop: metric(md() ? "mdPaddingBlockStart" : "smPaddingBlock"),
    paddingBottom: metric(md() ? "mdPaddingBlockEnd" : "smPaddingBlock"), borderBottomWidth: props.bordered ? 1 : 0,
    borderBottomColor: token("color.border.subtle"), backgroundColor: token("color.surface.raised"),
  }, props.style]}>
    <If when={props.leadingOverflow === "scroll"} else={<ToolbarGroup>{props.leading ?? props.children}</ToolbarGroup>}>
      <ScrollArea orientation="horizontal" edgeFade scrollbarVisibility="hidden" style={{ flex: 1 }}>
        <ToolbarGroup>{props.leading ?? props.children}</ToolbarGroup>
      </ScrollArea>
    </If>
    <If when={props.center != null}><ToolbarGroup>{props.center}</ToolbarGroup></If>
    <ToolbarGroup style={{ justifySelf: "end" }}>{props.trailing}</ToolbarGroup>
  </NativeToolbar>;
}

export function ToolbarGroup(props: { children?: JSX.Element; label?: string; gap?: "sm" | "md"; style?: StyleProp<ViewStyle> }) {
  return <NativeToolbarGroup accessibilityLabel={props.label} style={[{ flexDirection: "row", alignItems: "center", minWidth: 0,
    gap: space(props.gap === "md" ? 2 : 1) }, props.style]}>{props.children}</NativeToolbarGroup>;
}

export function ToolbarSeparator() {
  return <NativeToolbarSeparator style={{ width: 1, height: space(4), flexShrink: 0, backgroundColor: token("color.border.subtle") }} />;
}

export function ToolbarBadge(props: Parameters<typeof NumberBadge>[0]) { return <NumberBadge {...props} />; }

export function SplitViewSurface(props: Pick<ViewProps, "onFileDrop" | "accessibilityLabel" | "testID"> & {
  active?: boolean; visible?: boolean; style?: StyleProp<ViewStyle>; children?: JSX.Element;
}) {
  return <View onFileDrop={props.onFileDrop} accessibilityLabel={props.accessibilityLabel} testID={props.testID}
    accessibilityElementsHidden={props.visible === false || props.active === false}
    style={[{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden", display: props.visible === false ? "none" : undefined,
      pointerEvents: props.active === false ? "none" : undefined }, props.style]}>{props.children}</View>;
}

export function SplitViewPrimaryDock(props: { children?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, minHeight: 0, minWidth: 0 }, props.style]}>
    {props.children}
  </View>;
}

export function SplitView(props: { primary: JSX.Element; secondary: JSX.Element; header?: JSX.Element; dividerActions?: JSX.Element;
  mode?: "primary" | "split" | "secondary"; layout?: "split" | "overlay"; secondarySide?: "left" | "right";
  axis?: "horizontal" | "vertical"; rightSize?: number; defaultRightSize?: number;
  minLeftSize?: number; minRightSize?: number; maxRightSize?: number; onRightSizeChange?: (size: number) => void;
  disabled?: boolean; dividerLabel: string; style?: StyleProp<ViewStyle>; testID?: string }) {
  const preferred = signal(props.defaultRightSize ?? 320);
  const side = () => props.secondarySide ?? "right";
  const size = () => props.rightSize ?? preferred();
  const mode = () => props.mode ?? "split";
  const overlay = () => props.layout === "overlay";
  const secondaryFirst = () => side() === "left";
  const changeSize = (nextSize: number) => {
    if (props.rightSize === undefined) preferred.set(nextSize);
    props.onRightSizeChange?.(nextSize);
  };
  const secondary = <ResizablePanel size={size()} minSize={props.minRightSize ?? 0} maxSize={props.maxRightSize}
    visible={mode() !== "primary"} fixed={mode() === "split"} onResize={({ size }) => changeSize(size)}
    style={{ overflow: "hidden", minWidth: 0, minHeight: 0, backgroundColor: overlay() ? token("color.surface.raised") : undefined }}>
    {props.secondary}
  </ResizablePanel>;
  const primary = <ResizablePanel minSize={props.minLeftSize ?? 0} visible={mode() !== "secondary"}
    style={{ overflow: "hidden", minWidth: 0, minHeight: 0, pointerEvents: overlay() ? "none" : undefined }}>
    <If when={!overlay()}>{props.primary}</If>
  </ResizablePanel>;
  return <View testID={props.testID} style={[{ flex: 1, minHeight: 0, minWidth: 0, overflow: "hidden" }, props.style]}>
    {props.header}
    <View style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative" }}>
      <If when={overlay() && mode() !== "secondary"}><SplitViewPrimaryDock>{props.primary}</SplitViewPrimaryDock></If>
      <ResizablePanelGroup axis={props.axis} disabled={props.disabled} handleAccessibilityLabel={props.dividerLabel}
        handleStyle={{ backgroundColor: token("color.border.subtle") }} renderHandle={props.dividerActions ? () => props.dividerActions : undefined}
        style={{ flex: 1, position: overlay() ? "absolute" : undefined, top: overlay() ? 0 : undefined, bottom: overlay() ? 0 : undefined,
          left: overlay() ? 0 : undefined, right: overlay() ? 0 : undefined, pointerEvents: overlay() ? "box-none" : undefined }}>
        <If when={secondaryFirst()} else={[primary, secondary]}>{secondary}{primary}</If>
      </ResizablePanelGroup>
    </View>
  </View>;
}

export interface SplitHandleProps {
  onDelta: (delta: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onReset?: () => void;
  keyboardResize?: { value: number; min: number; max: number; setValue: (value: number) => void };
  /** `"vertical"` (default) resizes side-by-side panes horizontally; `"horizontal"` resizes stacked panes vertically. */
  orientation?: "vertical" | "horizontal";
  seamColor?: string;
  hoverColor?: string;
  activeColor?: string;
  seam?: boolean;
  accessibilityLabel?: string;
  style?: ViewStyle;
}

const activeSplitDragCount = signal(0);

/** True while the user is dragging any `SplitHandle` resize edge. */
export const splitDragging = computed(() => activeSplitDragCount() > 0);

/**
 * Tactile vertical or horizontal split resize handle: optional 1px full-edge
 * seam hairline paired with a centered GPU-scaled pill grip that reveals on hover/drag.
 */
export function SplitHandle(props: SplitHandleProps) {
  const isHorizontal = () => props.orientation === "horizontal";
  const backwardKey = () => isHorizontal() ? "ArrowUp" : "ArrowLeft";
  const forwardKey = () => isHorizontal() ? "ArrowDown" : "ArrowRight";
  const hovered = signal(false);
  const seamColor = () => props.seamColor ?? token("color.border.subtle");
  const hoverColor = () => props.hoverColor ?? token("color.border.strong");
  const activeColor = () => props.activeColor ?? token("color.accent.default");
  const duration = () => reduceMotion() ? 0 : MOTION_DURATION.fast;
  const dragging = signal(false);
  let dragCounted = false;
  let lastOffset = 0;
  let pendingDelta = 0;
  let dragRafId: number | null = null;

  const flushPendingDelta = () => {
    if (dragRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(dragRafId);
    }
    dragRafId = null;
    if (pendingDelta !== 0) {
      const delta = pendingDelta;
      pendingDelta = 0;
      props.onDelta(delta);
    }
  };

  const setDragging = (next: boolean) => {
    if (next === dragCounted) return;
    if (!next) flushPendingDelta();
    dragCounted = next;
    dragging.set(next);
    activeSplitDragCount.update(n => Math.max(0, n + (next ? 1 : -1)));
    props.onDragStateChange?.(next);
  };
  cleanup(() => setDragging(false));

  const responder = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => {
      lastOffset = 0;
      pendingDelta = 0;
      setDragging(true);
    },
    onPanResponderMove: (_e, state) => {
      const current = isHorizontal() ? state.dy : state.dx;
      const delta = current - lastOffset;
      lastOffset = current;
      if (delta === 0) return;
      if (typeof requestAnimationFrame !== "function") {
        props.onDelta(delta);
        return;
      }
      pendingDelta += delta;
      if (dragRafId === null) {
        dragRafId = requestAnimationFrame(() => {
          dragRafId = null;
          if (pendingDelta !== 0) {
            const batchDelta = pendingDelta;
            pendingDelta = 0;
            props.onDelta(batchDelta);
          }
        });
      }
    },
    onPanResponderRelease: () => {
      setDragging(false);
    },
    onPanResponderTerminate: () => {
      setDragging(false);
    },
  });

  return (
    <View
      {...responder.panHandlers}
      role={props.keyboardResize ? "adjustable" : undefined}
      focusable={props.keyboardResize ? true : undefined}
      accessibilityValue={props.keyboardResize && { min: props.keyboardResize.min, max: props.keyboardResize.max, now: props.keyboardResize.value }}
      accessibilityLabel={props.accessibilityLabel ?? "Resize pane"}
      captureKeys={props.keyboardResize
        ? [backwardKey(), forwardKey(), `shift+${backwardKey()}`, `shift+${forwardKey()}`, "Home", "End"]
        : undefined}
      onKeyDown={event => {
        const resize = props.keyboardResize;
        if (!resize || dragging()) return;
        const step = event.modifiers.shift ? 40 : 10;
        if (event.key === backwardKey()) resize.setValue(Math.max(resize.min, resize.value - step));
        else if (event.key === forwardKey()) resize.setValue(Math.min(resize.max, resize.value + step));
        else if (event.key === "Home") resize.setValue(resize.min);
        else if (event.key === "End") resize.setValue(resize.max);
      }}
      focusVisibleStyle={props.keyboardResize ? focusPaint() : undefined}
      onPress={e => {
        if (e.clickCount >= 2) props.onReset?.();
      }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      style={[
        {
          position: "relative",
          ...(isHorizontal() ? { height: 9, width: "100%" } : { width: 9 }),
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
          cursor: isHorizontal() ? "ns-resize" : "ew-resize",
          userSelect: "none",
          backgroundColor: "transparent",
        },
        props.style,
      ]}
    >
      <If when={props.seam !== false}>
        <View
          style={{
            position: "absolute",
            ...(isHorizontal()
              ? { left: 0, right: 0, height: 1 }
              : { top: 0, bottom: 0, width: 1 }),
            backgroundColor: dragging() ? activeColor() : hovered() ? hoverColor() : seamColor(),
            transitionProperty: "background-color", transitionDuration: duration(), transitionTimingFunction: "linear",
          }}
        />
      </If>
      <View
        style={{
          width: isHorizontal() ? 44 : 3,
          height: isHorizontal() ? 3 : 44,
          borderRadius: sizeToken("radius.pill"),
          opacity: dragging() || hovered() ? 1 : 0,
          transform: isHorizontal()
            ? [{ scaleX: dragging() ? 1.1 : hovered() ? 0.84 : 0.62 }]
            : [{ scaleY: dragging() ? 1.1 : hovered() ? 0.84 : 0.62 }],
          backgroundColor: dragging() ? activeColor() : hoverColor(),
          transitionProperty: "opacity, transform, background-color",
          transitionDuration: duration(),
          transitionTimingFunction: "linear",
        }}
      />
    </View>
  );
}

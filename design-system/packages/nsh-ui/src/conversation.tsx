import type { GlyphArtwork } from "./appearance";
import { computed, reduceMotion, Scroll, signal, View, type JSX, type StyleProp, type TextStyle, type ViewProps, type ViewRef, type ViewStyle } from "nsh";
import type { TextViewSelectionEvent } from "nsh/base";
import { Button } from "./controls";
import { OverflowText } from "./content";
import { focusPaint, Glyph, sizeToken, space, TextLabel, token, useAppearance, type Tone } from "./appearance";
import { Spinner } from "./spinner";
import { desktopWheelLineHeight, MOTION_DURATION } from "./motion";
import { resolveTooltipElement } from "./tooltipBubble";

export const flowSize = (name: string) => sizeToken(`control.flowChat.${name}`);

export function ConversationTitle(props: { children?: JSX.Element; testID?: string; lineHeight?: number; style?: StyleProp<TextStyle> }) {
  const size = () => {
    const base = sizeToken("type.heading.section.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  return <TextLabel heading={2} testID={props.testID} size={size()}
    lineHeight={props.lineHeight ?? Math.round(size() * sizeToken("type.heading.section.lineHeight"))}
    weight={sizeToken("type.heading.section.fontWeight")}
    style={[{ minWidth: 0, flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis", userSelect: "none" }, props.style]}>
    {props.children}
  </TextLabel>;
}

export function ConversationToolbar(props: { children?: JSX.Element; actions?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minWidth: 0,
    gap: sizeToken("space.1") }, props.style]}>
    {props.children}
    {props.actions}
  </View>;
}

export function MessageActionRow(props: { children?: JSX.Element; label?: string; visible?: boolean;
  live?: boolean; style?: StyleProp<ViewStyle> }) {
  return <View accessibilityLabel={props.label} accessibilityLiveRegion={props.live ? "polite" : undefined}
    style={[{ flexDirection: "row", alignItems: "center", minHeight: flowSize("metadataActionSize"),
      gap: sizeToken("space.1") / 2, opacity: props.visible === false ? 0 : 1 }, props.style]}
    focusWithinStyle={{ opacity: 1 }}>
    {props.children}
  </View>;
}

function userMessageWidth() {
  const value = token("control.flowChat.userMessageMaxWidth");
  const width = /^min\(([\d.]+%),\s*([\d.]+)rem\)$/.exec(value);
  if (width) return { relative: width[1] as `${number}%`, absolute: Number(width[2]) * 16 };
  if (/^[\d.]+%$/.test(value)) return { relative: value as `${number}%`, absolute: undefined };
  return { relative: "100%" as const, absolute: flowSize("userMessageMaxWidth") };
}

export const flowMessageWidthLimit = () => userMessageWidth().relative;

function userMessageRadius() {
  const value = token("control.flowChat.userMessageRadius");
  const sum = /^calc\(([\d.]+)px\s*\+\s*([\d.]+)px\)$/.exec(value);
  return sum ? Number(sum[1]) + Number(sum[2]) : flowSize("userMessageRadius");
}

export function UserMessageSurface(props: {
  children?: JSX.Element;
  expanded?: boolean;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  messageRef?: (view: ViewRef | null) => void;
  onSelectionChange?: (event: TextViewSelectionEvent) => void;
}) {
  const radius = () => userMessageRadius();
  const maxWidth = () => Math.min(userMessageWidth().absolute ?? Infinity, props.expanded ? Infinity : 28 * 16);
  return <View ref={view => props.messageRef?.(view)} testID={props.testID} selectable={Boolean(props.onSelectionChange)}
    onSelectionChange={props.onSelectionChange}
    style={[{
      alignSelf: "flex-end", minWidth: 0, maxWidth: Number.isFinite(maxWidth()) ? maxWidth() : undefined,
      gap: sizeToken("space.1"), borderRadius: radius(), borderCurve: "continuous",
      paddingHorizontal: radius(), paddingVertical: flowSize("userMessagePaddingBlock"),
      backgroundColor: token("color.action.quiet.hover"),
    }, props.style]}>
    {props.children}
  </View>;
}

/** The status callout inside a conversation turn. Actions and diagnostics belong to its caller. */
export function TurnNotice(props: {
  title: string;
  tone: "danger" | "warning" | "muted";
  summary?: string;
  actions?: JSX.Element;
  children?: JSX.Element;
  trailing?: JSX.Element;
  detailsLabel?: string;
  facts?: readonly string[];
  diagnostic?: string;
  diagnosticAction?: JSX.Element;
  testID?: string;
}) {
  const expanded = signal(false);
  const titleSize = () => {
    const size = sizeToken("type.flow.control.fontSize");
    return useAppearance().scaleText?.(size) ?? size;
  };
  const titleLineHeight = () => Math.round(titleSize() * sizeToken("type.flow.control.lineHeight"));
  const supportSize = () => {
    const size = sizeToken("type.flow.support.fontSize");
    return useAppearance().scaleText?.(size) ?? size;
  };
  const supportLineHeight = () => Math.round(supportSize() * sizeToken("type.flow.support.lineHeight"));
  const quiet = () => props.tone === "muted";
  const glyphName = () => (props.tone === "muted" ? "info" : props.tone === "warning" ? "warning" : "alert-circle");
  const glyphColor = () => token(quiet() ? "color.content.muted" : `color.status.${props.tone}.emphasis`);
  const actions = computed(() => props.actions);
  const trailing = computed(() => props.trailing);
  const hasInlineControls = () => Boolean(actions() || trailing() || props.detailsLabel);
  const compactGap = () => space(1) + space(1) / 2;
  return (
    <View
      testID={props.testID}
      role={props.tone === "danger" ? "alert" : "region"}
      accessibilityLabel={props.title}
      style={{ width: "100%", minWidth: 0, flexDirection: "column", gap: compactGap() }}
    >
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          minHeight: flowSize("metadataActionSize"),
          rowGap: space(1),
          columnGap: space(2),
          minWidth: 0,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: compactGap(), flexShrink: 1, minWidth: 0 }}>
          <View style={{ height: titleLineHeight(), justifyContent: "center", flexShrink: 0 }}>
            <Glyph paths={glyphName()} size={flowSize("rowIconSize")} color={glyphColor()} />
          </View>
          <TextLabel
            tone={quiet() ? "secondary" : "default"}
            size={titleSize()}
            lineHeight={titleLineHeight()}
            weight={quiet() ? "400" : sizeToken("type.label.sm.fontWeight")}
            style={{ flexShrink: 1, minWidth: 0 }}
          >
            {props.title}
          </TextLabel>
          <If when={props.summary}>
            {summary => (
              <OverflowText
                size={supportSize()}
                behavior="fade"
                overflowStyle="ellipsis"
                style={{ flexShrink: 1, minWidth: 0, maxWidth: 320 }}
                textStyle={{ color: token("color.content.muted"), lineHeight: supportLineHeight() }}
              >
                {summary()}
              </OverflowText>
            )}
          </If>
        </View>
        <If when={hasInlineControls()}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(1), flexShrink: 0, minWidth: 0 }}>
            <View
              accessibilityElementsHidden
              style={{
                width: sizeToken("border.width.default"),
                height: space(3),
                backgroundColor: token("color.border.subtle"),
                marginRight: space(1),
                flexShrink: 0,
              }}
            />
            {actions()}
            {trailing()}
            <If when={props.detailsLabel}>
              {label => (
                <Button
                  label={label()}
                  testID={props.testID ? `${props.testID}-details` : undefined}
                  expanded={expanded()}
                  variant="quiet"
                  size="xs"
                  pill={false}
                  trailing={
                    <Glyph
                      paths={expanded() ? "chevron-down" : "chevron-right"}
                      size={sizeToken("control.icon.sizeXs")}
                      color={token("color.content.muted")}
                    />
                  }
                  style={{
                    paddingHorizontal: compactGap(),
                    borderRadius: sizeToken("radius.sm"),
                    borderWidth: 0,
                  }}
                  contentStyle={{ gap: space(1) / 2 }}
                  onPress={() => expanded.update(value => !value)}
                >
                  <TextLabel
                    tone="muted"
                    size={supportSize()}
                    lineHeight={supportLineHeight()}
                    style={{ userSelect: "none" }}
                  >
                    {label()}
                  </TextLabel>
                </Button>
              )}
            </If>
          </View>
        </If>
      </View>
      {props.children}
      <If when={Boolean(props.detailsLabel) && expanded()}>
        <View
          role="group"
          accessibilityLabel={props.detailsLabel}
          style={{
            width: "100%",
            maxWidth: 520,
            minWidth: 0,
            gap: compactGap(),
            paddingHorizontal: space(3),
            paddingVertical: space(2),
            borderRadius: sizeToken("radius.md"),
            borderCurve: "continuous",
            borderWidth: sizeToken("border.width.default"),
            borderColor: token("color.border.subtle"),
            backgroundColor: token("color.surface.tertiary"),
          }}
        >
          <If when={(props.facts?.length ?? 0) > 0 || Boolean(props.diagnosticAction)}>
            <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: space(2), minWidth: 0 }}>
              <View style={{ flex: 1, minWidth: 0, gap: space(1) / 2 }}>
                <Each of={props.facts ?? []}>
                  {line => <TextLabel mono size={sizeToken("type.meta.fontSize")} tone="muted" style={{ minWidth: 0 }}>{line()}</TextLabel>}
                </Each>
              </View>
              {props.diagnosticAction}
            </View>
          </If>
          <If when={props.diagnostic}>
            {diagnostic => (
              <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: 240, minHeight: 0 }} scrollbar>
                <TextLabel
                  mono
                  tone="muted"
                  size={sizeToken("type.meta.fontSize")}
                  lineHeight={Math.round(sizeToken("type.meta.fontSize") * 1.5)}
                  style={{ minWidth: 0, userSelect: "text" }}
                >
                  {diagnostic()}
                </TextLabel>
              </Scroll>
            )}
          </If>
        </View>
      </If>
    </View>
  );
}

export function FlowBody(props: { children?: JSX.Element; tone?: Tone; strong?: boolean; lines?: number }) {
  return <TextLabel tone={props.tone} size={sizeToken("type.flow.control.fontSize")}
    lineHeight={sizeToken("type.flow.body.fontSize") * sizeToken("type.flow.body.lineHeight")}
    weight={props.strong ? sizeToken("type.label.lg.fontWeight") : sizeToken("type.flow.control.fontWeight")}
    style={{ minWidth: 0, flexShrink: props.lines ? 1 : 0, numberOfLines: props.lines, textOverflow: props.lines ? "ellipsis" : undefined }}>
    {props.children}
  </TextLabel>;
}

export function ToolCardSurface(props: { children?: JSX.Element; mutedOpacity?: number; confirmation?: boolean;
  appearance?: "prominent" | "ambient"; style?: StyleProp<ViewStyle>; testID?: string }) {
  const prominent = () => props.appearance === "prominent";
  return <View testID={props.testID} style={[{ width: "100%", minWidth: 0, borderCurve: "continuous",
    gap: flowSize(prominent() ? "cardGap" : "inlineGap"),
    borderRadius: prominent() ? flowSize("cardRadius") : sizeToken("radius.md"),
    borderWidth: prominent() ? 1 : undefined,
    borderColor: props.confirmation ? token("color.status.warning.border") : prominent() ? token("color.border.subtle") : "transparent",
    backgroundColor: prominent() ? token("color.surface.raised") : "transparent",
    paddingHorizontal: prominent() ? flowSize("cardPaddingInline") : undefined,
    paddingVertical: prominent() ? flowSize("cardPaddingBlock") : undefined,
    opacity: props.mutedOpacity ?? 1,
  }, props.style]}>{props.children}</View>;
}

export function ToolCardDetails(props: { children?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ minWidth: 0, gap: space(2), paddingHorizontal: sizeToken("control.toolCard.expandedPaddingInline"),
    paddingVertical: space(2), borderRadius: sizeToken("radius.md"), backgroundColor: token("color.surface.tertiary") }, props.style]}>
    {props.children}
  </View>;
}

export function flowTranscriptRowStyle(height: number, interactive: boolean): ViewStyle {
  const inset = space(1) + space(1) / 2;
  return {
    flexDirection: "row", alignItems: "center", gap: space(2), minHeight: height, paddingHorizontal: inset,
    paddingVertical: 0, marginLeft: -inset, borderRadius: sizeToken("radius.md"), borderCurve: "continuous",
    cursor: interactive ? "pointer" : "default", userSelect: interactive ? "none" : undefined,
  };
}

export function FlowDisclosureRow(props: Pick<ViewProps, "style" | "hoverStyle" | "activeStyle" | "focusVisibleStyle" |
  "onPress" | "onMouseEnter" | "onMouseLeave" | "onFocus" | "onBlur" | "hitSlop" | "tooltip" | "accessibilityHint"> & {
  label: string; expanded?: boolean; children?: JSX.Element;
}) {
  return <View role={props.onPress ? "button" : undefined} accessibilityLabel={props.label} accessibilityHint={props.accessibilityHint}
    accessibilityState={props.onPress ? { expanded: props.expanded } : undefined} tooltip={resolveTooltipElement(props.tooltip)} hitSlop={props.hitSlop}
    onPress={props.onPress} onMouseEnter={props.onMouseEnter} onMouseLeave={props.onMouseLeave} onFocus={props.onFocus} onBlur={props.onBlur}
    style={[{ flexDirection: "row", alignItems: "center", minWidth: 0, borderRadius: sizeToken("radius.sm"),
      gap: flowSize("rowIconGap"), cursor: props.onPress ? "pointer" : "default", userSelect: "none",
      transitionProperty: "background-color, transform", transitionDuration: reduceMotion() ? 0 : MOTION_DURATION.fast, transitionTimingFunction: "linear" }, props.style]}
    hoverStyle={props.hoverStyle ?? (props.onPress ? { backgroundColor: token("color.surface.subtle") } : undefined)}
    activeStyle={props.activeStyle} focusVisibleStyle={props.focusVisibleStyle ?? (props.onPress ? focusPaint(-1) : undefined)}>
    {props.children}
  </View>;
}

export function FlowRowIconSlot(props: { children?: JSX.Element; size?: number; style?: StyleProp<ViewStyle> }) {
  const size = () => props.size ?? sizeToken("control.icon.sizeMd");
  return <View style={[{ width: size(), height: size(), alignItems: "center", justifyContent: "center", flexShrink: 0 }, props.style]}>
    {props.children}
  </View>;
}

export function FlowCard(props: {
  label: string;
  summary?: string;
  glyph: GlyphArtwork;
  leading?: JSX.Element;
  children?: JSX.Element;
  trailing?: JSX.Element;
  expanded?: boolean;
  onToggle?: () => void;
  prominent?: boolean;
  tone?: Tone;
  live?: boolean;
  previewState?: "hover" | "focus" | "confirmation";
  statusLabel?: string;
}) {
  const content = () => <>
    <If when={props.live} else={props.leading ?? <Glyph paths={props.glyph} size={flowSize("rowIconSize")} tone={props.tone ?? "muted"} />}>
      <Spinner size={flowSize("rowIconSize")} />
    </If>
    <FlowBody strong={props.prominent} tone={props.tone ?? "secondary"}>{props.label}</FlowBody>
    <If when={props.summary}><View style={{ flex: 1, minWidth: 0 }}><FlowBody tone="muted" lines={1}>{props.summary}</FlowBody></View></If>
    <If when={props.statusLabel}><FlowBody tone={props.tone ?? "muted"}>{props.statusLabel}</FlowBody></If>
  </>;
  const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, gap: flowSize("controlGap"), minWidth: 0,
    minHeight: flowSize("rowIconSize") + 2 * flowSize("controlPaddingBlock"), flex: 1 });
  return <ToolCardSurface appearance={props.prominent ? "prominent" : "ambient"} confirmation={props.previewState === "confirmation"}>
    <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: flowSize("controlGap") }}>
      <If when={props.onToggle} else={<View style={row()}>{content()}</View>}>
        <Button label={props.label} expanded={props.expanded} onPress={() => props.onToggle?.()} size="xs" variant="quiet"
          style={[row(), { justifyContent: "flex-start", alignSelf: "stretch", paddingHorizontal: 0, minHeight: row().minHeight,
            backgroundColor: props.previewState === "hover" ? token("color.action.neutral.surfaceHover") : undefined,
            outlineWidth: props.previewState === "focus" ? 2 : 0, outlineColor: token("color.focus.ring") }]}>
          {content()}
          <Glyph paths={props.expanded ? "chevron-down" : "chevron-right"} size={flowSize("rowIconSize")} tone="muted" />
        </Button>
      </If>
      {props.trailing}
    </View>
    <If when={props.expanded}><View style={{ marginLeft: props.prominent ? 0 : flowSize("rowIconSize") + flowSize("controlGap"),
      gap: flowSize("controlGap"), minWidth: 0 }}>{props.children}</View></If>
  </ToolCardSurface>;
}

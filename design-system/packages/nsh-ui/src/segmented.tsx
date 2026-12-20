import { effect, reduceMotion, signal, untracked, View, type JSX, type StyleProp, type TextStyle, type ViewProps, type ViewRef, type ViewStyle } from "nsh";
import { focusPaint, ink, lineBoxHeight, selectedRowFontWeight, sizeToken, space, TextLabel, token, uiFontWeight, useAppearance, type Tone } from "./appearance";
import { Icon, type LibraryIconName } from "./icon";
import { MOTION_DURATION, paintTransition, tactileActiveStyle } from "./motion";

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  ariaLabel?: string;
  testID?: string;
  badge?: string | number;
  icon?: LibraryIconName;
  leading?: JSX.Element;
  disabled?: boolean;
  tone?: Tone;
}

function optionalToken(name: string, fallback: string): string {
  const value = useAppearance().tokens[name];
  return typeof value === "string" ? value : token(fallback);
}

export function SegmentedControl<T extends string>(props: {
  label?: string;
  options: readonly SegmentOption<T>[];
  value?: T;
  defaultValue?: T;
  onValueChange?: (value: T) => void;
  disabled?: boolean;
  size?: "xs" | "sm" | "md";
  variant?: "pill" | "segmented";
  interaction?: "tabs" | "buttons";
  fill?: boolean;
  wrap?: boolean;
  scrollable?: boolean;
  minHeight?: number;
  hitArea?: (height: number) => ViewProps["hitSlop"];
  style?: StyleProp<ViewStyle>;
}) {
  const internal = signal<T | undefined>(props.defaultValue ?? props.options.find(item => !item.disabled)?.value);
  const selection = () => props.value ?? internal();
  const metric = (key: string) => sizeToken("control.segmentedControl." + key);
  const large = () => props.size === "md";
  const small = () => props.size === "xs";
  const pills = () => props.variant === "pill";
  const segmented = () => props.variant === "segmented";
  const border = () => segmented() ? 1 : 0;
  const pad = () => pills() ? 0 : metric(large() || (segmented() && !small()) ? "paddingMd" : "padding");
  const trackRadius = () => {
    if (!segmented()) return metric("radius");
    if (small()) return sizeToken("radius.sm");
    return sizeToken(large() ? "radius.lg" : "radius.md");
  };
  const itemHeight = () => {
    if (small()) return sizeToken("control.button.xsHeight") - 2 * (pad() + border());
    if (segmented()) {
      return (large() ? metric("segmentHeightMd") : sizeToken("control.height.sm") - 2 * pad()) - 2 * border();
    }
    if (pills() && large()) return sizeToken("control.height.md");
    return metric(large() ? "segmentHeightMd" : "segmentHeight");
  };
  const radius = () => {
    if (pills()) return large() ? sizeToken("radius.pill") : metric("pillSegmentRadius");
    if (!segmented()) return metric("segmentRadius");
    if (small()) return sizeToken("radius.xs");
    return sizeToken(large() ? "radius.md" : "radius.sm");
  };
  const frames = signal<Readonly<Record<string, { x: number; width: number }>>>({});
  const pointer = signal<ViewRef | null>(null);
  const frame = () => {
    const value = selection();
    return !pills() && !props.wrap && value !== undefined ? frames()[value] : undefined;
  };
  let lastAnimatedSelection = untracked(selection);
  const moveThumb = () => {
    if (untracked(frame) && !reduceMotion()) {
      pointer()?.animateLayout({ type: "linear", duration: MOTION_DURATION.fast });
    }
  };
  // Animate controlled external `props.value` updates as smoothly as pointer presses.
  effect(() => {
    const next = selection();
    if (next !== lastAnimatedSelection) {
      lastAnimatedSelection = next;
      moveThumb();
    }
  });
  const select = (value: T) => {
    if (value === selection()) return;
    lastAnimatedSelection = value;
    moveThumb();
    if (props.value === undefined) internal.set(value);
    props.onValueChange?.(value);
  };
  const width = () => props.wrap && props.options.length > 5
    ? `${100 / Math.min(4, Math.ceil(props.options.length / 2)) - 2}%` as const
    : props.wrap || props.fill ? 0 : "auto";
  const trackBg = () => pills() ? "transparent"
    : optionalToken("color.control.segmented.track", segmented() ? "color.action.neutral.surface" : "color.action.neutral.surfaceHover");
  const thumb = () => optionalToken("color.control.segmented.thumb", "color.surface.raised");
  const thumbShadow = () => segmented() ? optionalToken("shadow.segmentedThumb", "shadow.xs") : undefined;
  const trackGap = () => pills() ? space(2) : segmented() ? 2 : metric("gap");
  const itemGap = () => large() ? metric("segmentGap") + 2 : metric("segmentGap");
  const itemPadding = () => {
    if (large()) return metric("segmentPaddingInlineMd") + (segmented() ? 2 : 0);
    if (segmented() && !small()) return metric("segmentPaddingInline") + 2;
    return metric("segmentPaddingInline");
  };
  const font = () => {
    const base = sizeToken(small() ? "type.meta.fontSize"
      : segmented() && !large() ? "type.label.sm.fontSize" : "type.label.md.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  const badgeFont = () => {
    const base = sizeToken("type.meta.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  const labelLine = () => Math.round(font() * sizeToken("type.label.md.lineHeight"));
  const height = () => Math.max((props.minHeight ?? 0) - 2 * (pad() + border()), itemHeight(),
    lineBoxHeight(labelLine()) + (pills() ? 2 : 0));
  const selectedWeight = (): TextStyle["fontWeight"] => segmented()
    ? selectedRowFontWeight()
    : uiFontWeight(sizeToken("type.label.selected.fontWeight"));
  return <View role={props.interaction === "buttons" ? "group" : "tablist"} accessibilityLabel={props.label}
    style={[{ boxSizing: "border-box", flexDirection: "row", alignItems: "center",
      width: props.fill || props.wrap ? "100%" : "fit-content", maxWidth: props.scrollable ? undefined : "100%", flexShrink: 0,
      padding: pad(), borderRadius: pills() ? 0 : trackRadius(),
      borderCurve: "continuous",
      borderWidth: border(),
      borderColor: segmented() ? token("color.border.subtle") : undefined,
      backgroundColor: trackBg() }, props.style]}>
    <View style={{ position: "relative", flexDirection: "row", flexWrap: props.wrap ? "wrap" : undefined, alignItems: "center",
      width: props.fill || props.wrap ? "100%" : undefined, maxWidth: props.scrollable ? undefined : "100%",
      minWidth: 0, flexGrow: props.fill || props.wrap ? 1 : 0, gap: trackGap() }}>
      <If when={frame()}>{active => <View ref={node => pointer.set(node)} accessibilityElementsHidden
        style={{ position: "absolute", left: active().x, top: 0, width: active().width, height: height(),
          boxSizing: "border-box", borderRadius: radius(), borderCurve: "continuous", backgroundColor: thumb(),
          boxShadow: thumbShadow(), pointerEvents: "none" }} />}</If>
      <Each of={props.options} key={option => option.value}>{option => {
        const chosen = () => selection() === option().value;
        const disabled = () => props.disabled || option().disabled;
        const hovered = signal(false);
        const color = () => token(disabled() ? "color.action.neutral.contentDisabled"
          : chosen() && option().tone ? ink[option().tone!]
          : chosen() && pills() ? "color.action.primary.content"
          : chosen() ? "color.content.primary"
          : hovered() ? "color.content.primary"
          : segmented() ? "color.content.muted" : "color.action.neutral.content");
        const fallbackThumb = () => !pills() && chosen() && !frame();
        return <View role={props.interaction === "buttons" ? "button" : "tab"} disabled={disabled()}
          testID={option().testID} accessibilityLabel={option().ariaLabel ?? option().label}
          accessibilityState={props.interaction === "buttons" ? { pressed: chosen() } : { selected: chosen() }}
          hitSlop={props.hitArea?.(height())} focusVisibleStyle={focusPaint()}
          onMouseEnter={() => hovered.set(true)}
          onMouseLeave={() => hovered.set(false)}
          onPress={disabled() ? undefined : () => select(option().value)}
          onLayout={props.wrap || pills() ? undefined : event => {
            const { origin, size } = event.bounds;
            const prior = frames()[option().value];
            if (prior?.x === origin.x && prior.width === size.width) return;
            frames.update(all => ({ ...all, [option().value]: { x: origin.x, width: size.width } }));
          }}
          hoverStyle={!disabled() && !chosen() && !pills() ? { backgroundColor: token("color.surface.subtle") } : undefined}
          activeStyle={disabled() ? undefined : tactileActiveStyle(0.98)}
          style={{ boxSizing: "border-box", flexDirection: "row", alignItems: "center", justifyContent: "center", height: height(),
            minWidth: 0, flexGrow: props.fill || props.wrap ? 1 : 0, flexBasis: width(), flexShrink: props.scrollable ? 0 : 1,
            gap: itemGap(), paddingHorizontal: itemPadding(),
            borderRadius: radius(), borderCurve: "continuous", cursor: disabled() ? "not-allowed" : "pointer",
            borderWidth: pills() ? 1 : 0,
            borderColor: pills() ? token(chosen() ? "color.action.primary.background" : "color.action.neutral.border") : undefined,
            backgroundColor: pills() ? chosen() ? token("color.action.primary.background") : thumb()
              : fallbackThumb() ? thumb() : "transparent",
            boxShadow: fallbackThumb() ? thumbShadow() : undefined,
            ...paintTransition(MOTION_DURATION.fast) }}>
          {option().leading ?? (option().icon ? <Icon name={option().icon} size={metric(large() ? "iconSizeMd" : "iconSize")} tint={color()} /> : undefined)}
          <TextLabel size={font()} weight={chosen() ? selectedWeight() : sizeToken("type.label.md.fontWeight")}
            lineHeight={labelLine()}
            style={{ color: color(), minWidth: 0, flexShrink: props.scrollable ? 0 : 1, userSelect: "none",
              numberOfLines: 1, textOverflow: props.scrollable ? undefined : "ellipsis" }}>{option().label}</TextLabel>
          <If when={option().badge != null ? String(option().badge) : ""}>{badgeText => (
            <View style={{
              minWidth: large() ? 18 : 16,
              minHeight: large() ? 18 : 16,
              paddingHorizontal: large() ? 5 : 4,
              borderRadius: sizeToken("radius.pill"),
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              backgroundColor: token(chosen() && pills() ? "color.surface.subtle"
                : chosen() ? "color.action.neutral.surface" : "color.surface.subtle"),
            }}>
              <TextLabel size={badgeFont()} weight={String(sizeToken("type.label.sm.fontWeight")) as TextStyle["fontWeight"]}
                lineHeight={Math.round(badgeFont() * 1.1)}
                style={{
                  color: token(chosen() && pills() ? "color.action.primary.content"
                    : chosen() ? "color.content.secondary" : "color.content.muted"),
                  fontVariant: ["tabular-nums"],
                  userSelect: "none",
                }}>{badgeText()}</TextLabel>
            </View>
          )}</If>
        </View>;
      }}</Each>
    </View>
  </View>;
}

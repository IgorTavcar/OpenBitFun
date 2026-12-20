import { Text, View, signal, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { focusPaint, sizeToken, space, token, useAppearance, uiFontWeight } from "./appearance";
import { Icon } from "./icon";
import { MOTION_DURATION, pressTransition, tactileActiveStyle } from "./motion";
import { SelectionCapsule, type CapsuleFrame } from "./selectionCapsule";

export interface UnderlineTabsProps<T extends string> {
  options: ReadonlyArray<{ value: T; label: string; icon?: string; badge?: string | number; accessibilityLabel?: string }>;
  hitSlop?: number;
  compact?: boolean;
  instantMotion?: boolean;
  focusVisibleStyle?: ViewStyle;
  colors?: { borderSubtle: string; text: string; textMuted: string; textSecondary: string };
  lineHeight?: (size: number, leading: number) => number;
  value: T;
  size?: "sm" | "md";
  scrollable?: boolean;
  /** Optional trailing content rendered cleanly on the right of the tab baseline. */
  extra?: JSX.Element;
  style?: StyleProp<ViewStyle>;
  onChange: (value: T) => void;
}

export function UnderlineTabs<T extends string>(props: UnderlineTabsProps<T>) {
  const textSize = (size: number) => useAppearance().scaleText?.(size) ?? size;
  const textLineHeight = (size: number, leading: number) => props.lineHeight?.(size, leading) ?? Math.round(textSize(size) * leading);
  const isSm = () => (props.size ?? "md") === "sm";
  const phoneStrip = () => props.compact && props.scrollable && isSm();
  const frames = signal<Record<string, CapsuleFrame>>({});
  const measured = () => Boolean(frames()[props.value]);
  return (
    <View
      style={[
        {
          width: props.scrollable ? undefined : "100%",
          flexGrow: phoneStrip() ? 1 : undefined,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space(3),
          borderBottomWidth: 1,
          borderColor: (props.colors?.borderSubtle ?? token("color.border.subtle")),
        },
        props.style,
      ]}
    >
      <Tabs orientation="horizontal"
        style={{
          position: "relative",
          flexDirection: "row",
          alignItems: "center",
          flexShrink: props.scrollable ? 0 : 1,
          minWidth: 0,
          flexGrow: phoneStrip() ? 1 : undefined,
          justifyContent: phoneStrip() ? "space-between" : undefined,
          gap: phoneStrip() ? space(2) : isSm() ? space(4) : space(5),
        }}
      >
        <SelectionCapsule
          mode="underline"
          compact={props.compact}
          instantMotion={props.instantMotion}
          value={() => props.value}
          frames={frames}
          style={() => ({
            borderRadius: sizeToken("radius.pill"),
            backgroundColor: (props.colors?.text ?? token("color.content.primary")),
          })}
        />
        <Each of={props.options} key={option => option.value}>
          {option => {
            const active = () => option().value === props.value;
            return (
              <Tab
                hitSlop={props.hitSlop}
                accessibilityLabel={option().accessibilityLabel}
                selected={active()}
                onPress={() => props.onChange(option().value)}
                onLayout={event => {
                  const x = event.bounds.origin.x;
                  const y = event.bounds.origin.y;
                  const width = event.bounds.size.width;
                  const h = event.bounds.size.height;
                  const held = frames()[option().value];
                  if (held && held.x === x && held.y === y && held.width === width && held.height === h) return;
                  frames.update(all => ({ ...all, [option().value]: { x, y, width, height: h } }));
                }}
                style={{
                  position: "relative",
                  flexDirection: "row",
                  alignItems: "center",
                  flexShrink: props.scrollable ? 0 : 1,
                  minWidth: phoneStrip() ? 44 : 0,
                  minHeight: phoneStrip() ? 44 : undefined,
                  justifyContent: phoneStrip() ? "center" : undefined,
                  gap: space(1),
                  paddingTop: space(1),
                  paddingBottom: isSm() ? 9 : 10,
                  cursor: "pointer",
                  userSelect: "none",
                  ...pressTransition(MOTION_DURATION.fast),
                }}
                hoverStyle={{ opacity: 0.92 }}
                activeStyle={tactileActiveStyle(0.98)}
                focusVisibleStyle={props.focusVisibleStyle ?? focusPaint()}
              >
                <If when={option().icon ?? ""}>
                  {iconName => (
                    <Icon
                      name={iconName()}
                      size={isSm() ? 13 : 14}
                      tint={active() ? (props.colors?.text ?? token("color.content.primary")) : (props.colors?.textMuted ?? token("color.content.muted"))}
                    />
                  )}
                </If>
                <Text
                  style={{
                    flexShrink: props.scrollable ? 0 : 1,
                    minWidth: 0,
                    color: active() ? (props.colors?.text ?? token("color.content.primary")) : (props.colors?.textMuted ?? token("color.content.muted")),
                    fontSize: textSize(isSm() ? 13 : 14),
                    fontWeight: uiFontWeight(active() ? "600" : "500"),
                    lineHeight: textLineHeight(isSm() ? 13 : 14, 1.3),
                    numberOfLines: 1,
                    textOverflow: props.scrollable ? undefined : "ellipsis",
                  }}
                >
                  {option().label}
                </Text>
                <If
                  when={
                    option().badge !== undefined && option().badge !== null
                      ? String(option().badge)
                      : ""
                  }
                >
                  {badgeText => (
                    <Text
                      style={{
                        flexShrink: 0,
                        color: active() ? (props.colors?.textSecondary ?? token("color.content.secondary")) : (props.colors?.textMuted ?? token("color.content.muted")),
                        fontSize: textSize(11),
                        fontWeight: uiFontWeight("600"),
                        fontVariant: ["tabular-nums"],
                        lineHeight: textLineHeight(11, 1.24),
                      }}
                    >
                      {badgeText()}
                    </Text>
                  )}
                </If>
                <If when={active() && !measured()}>
                  <View
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: -1,
                      height: 2,
                      borderRadius: sizeToken("radius.pill"),
                      backgroundColor: (props.colors?.text ?? token("color.content.primary")),
                      pointerEvents: "none",
                    }}
                  />
                </If>
              </Tab>
            );
          }}
        </Each>
      </Tabs>
      <If when={Boolean(props.extra)}>
        <View style={{ flexShrink: 0, paddingBottom: space(1) }}>{props.extra}</View>
      </If>
    </View>
  );
}

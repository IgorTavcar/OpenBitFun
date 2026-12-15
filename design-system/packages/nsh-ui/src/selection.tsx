import { Text, View, type JSX, type StyleProp, type TextStyle, type ViewRef, type ViewStyle } from "nsh";
import { Button as NativeButton, Collapsible, Radio, RadioGroup } from "nsh/base";
import { focusPaint, Glyph, sizeToken, space, TextLabel, textRecipe, token, useAppearance, type GlyphArtwork } from "./appearance";
import { pressTransition } from "./motion";

export interface RadioOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export function RadioOptions<T extends string>(props: {
  label: string;
  value: T;
  items: readonly RadioOption<T>[];
  onChange: (value: T) => void;
  axis?: "vertical" | "horizontal";
  style?: StyleProp<ViewStyle>;
  itemStyle?: StyleProp<ViewStyle>;
  selectedStyle?: StyleProp<ViewStyle>;
  children: (item: () => RadioOption<T>) => JSX.Element;
}) {
  return (
    <RadioGroup axis={props.axis} accessibilityLabel={props.label} style={props.style}>
      <Each of={props.items} key={item => item.value}>
        {item => (
          <Radio checked={props.value === item().value} disabled={item().disabled}
            accessibilityLabel={item().label} onChange={() => props.onChange(item().value)}
            focusVisibleStyle={{ outlineWidth: 2, outlineColor: token("color.focus.ring"), outlineOffset: 2 }}
            checkedStyle={props.selectedStyle ?? { backgroundColor: token("color.selection.surface") }}
            style={[{ borderRadius: 8, cursor: "pointer" }, props.itemStyle]}>
            {props.children(item)}
          </Radio>
        )}
      </Each>
    </RadioGroup>
  );
}

export function Disclosure(props: {
  label: string;
  open: boolean;
  onChange: (open: boolean) => void;
  disabled?: boolean;
  children: JSX.Element;
  style?: StyleProp<ViewStyle>;
  triggerStyle?: StyleProp<ViewStyle>;
}) {
  return (
    <Collapsible open={props.open} style={props.style} content={props.children}>
      <NativeButton accessibilityLabel={props.label} accessibilityState={{ expanded: props.open }} disabled={props.disabled}
        onPress={() => props.onChange(!props.open)}
        focusVisibleStyle={{ outlineWidth: 2, outlineColor: token("color.focus.ring"), outlineOffset: 2 }}
        style={[{ minHeight: 32, flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "stretch" }, props.triggerStyle]}>
        <Glyph size={14} paths={props.open ? "chevron-down" : "chevron-right"} tone="muted" />
        <TextLabel size={13}>{props.label}</TextLabel>
      </NativeButton>
    </Collapsible>
  );
}

const KEY_HINT_GLYPHS = new Set([
  "⌃", "⌥", "⇧", "⌘",
  "↑", "↓", "←", "→",
  "↵", "⏎", "⌫", "⌦", "⇥", "⎋", "␣", "⇞", "⇟", "↖", "↘",
]);

/** Splits compact shortcut strings like `"⌘K"`, `"⇧⌘B"`, `"↑↓"`, or `"Ctrl+K"` into individual key tokens. */
export function splitKeyHintTokens(label: string): string[] {
  const trimmed = label.trim();
  if (!trimmed) return [];
  const tokens: string[] = [];
  for (const part of trimmed.split(/\s+/)) {
    let buffer = "";
    for (const ch of part) {
      if (KEY_HINT_GLYPHS.has(ch) || ch === "+") {
        if (buffer) {
          tokens.push(buffer);
          buffer = "";
        }
        tokens.push(ch);
      } else {
        buffer += ch;
      }
    }
    if (buffer) tokens.push(buffer);
  }
  return tokens;
}

/** Uses tighter spacing around explicit `+` separators (`Ctrl + K`) and fuller breathing room between adjacent key symbols (`⌘ K`). */
export function keyHintTokenGap(tokens: readonly string[], baseGap: number): number {
  return tokens.length > 2 && tokens.includes("+") ? Math.max(1, Math.round(baseGap / 2)) : baseGap;
}

export function KeyHint(props: { label: string; outlined?: boolean; style?: StyleProp<ViewStyle>; labelStyle?: StyleProp<TextStyle> }) {
  const fontSize = () => {
    const base = props.outlined ? 11 : sizeToken("type.micro.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  const tokens = () => splitKeyHintTokens(props.label);
  const gap = () => keyHintTokenGap(tokens(), space(1));
  return (
    <View
      accessibilityLabel={props.label}
      style={[{
        flexDirection: "row", alignItems: "center", justifyContent: "center", flexShrink: 0,
        gap: gap(),
        paddingHorizontal: space(1) + space(1) / 2, paddingVertical: props.outlined ? 1 : space(1) / 2,
        borderRadius: sizeToken("radius.xs"), borderCurve: "continuous", backgroundColor: token("color.keyHint.background"),
        borderWidth: props.outlined ? 1 : undefined, borderColor: props.outlined ? token("color.border.default") : undefined,
      }, props.style]}
    >
      <Each of={tokens()} key="index">
        {part => (
          <TextLabel mono={props.outlined} size={fontSize()} lineHeight={props.outlined ? Math.round(fontSize() * 14 / 11)
            : fontSize() * sizeToken("type.modifier.leading.none.lineHeight")}
            weight={props.outlined ? "500" : String(sizeToken("type.micro.fontWeight")) as TextStyle["fontWeight"]}
            style={[{ color: token("color.keyHint.content"), numberOfLines: 1, userSelect: "none",
              fontVariant: props.outlined ? ["tabular-nums"] : undefined,
              letterSpacing: props.outlined ? undefined : fontSize() * sizeToken("type.micro.letterSpacing") }, props.labelStyle]}>{part()}</TextLabel>
        )}
      </Each>
    </View>
  );
}

export type StatusDotVariant = "solid" | "ring" | "half";

export function StatusDot(props: { color?: string; size?: number; pulse?: boolean; variant?: StatusDotVariant;
  accessibilityLabel?: string; testID?: string }) {
  const size = () => props.size ?? 6;
  const color = () => props.color ?? token("color.accent.default");
  const variant = () => props.variant ?? "solid";
  return <View testID={props.testID} accessibilityLabel={props.accessibilityLabel} style={{
    boxSizing: "border-box", width: size(), height: size(), flexShrink: 0, overflow: "hidden",
    borderRadius: sizeToken("radius.pill"), borderWidth: variant() === "solid" ? 0 : 1.5,
    borderColor: color(), backgroundColor: variant() === "solid" ? color() : "transparent", flexDirection: "row",
    animationName: props.pulse ? "pulse" : "none", animationDuration: 1600,
    animationTimingFunction: "linear", animationIterationCount: props.pulse ? "infinite" : 1,
  }}>
    <If when={variant() === "half"}><View style={{ width: "50%", height: "100%", backgroundColor: color() }} /></If>
  </View>;
}

export function OptionRow(props: { label: string; selected: boolean; onPress: () => void; style?: StyleProp<ViewStyle>; children: JSX.Element; disabled?: boolean }) {
  return (
    <NativeButton role="option" accessibilityLabel={props.label} selected={props.selected} onPress={props.onPress} disabled={props.disabled}
      focusVisibleStyle={{ outlineColor: token("color.focus.ring"), outlineWidth: 2, outlineOffset: -2 }}
      hoverStyle={{ backgroundColor: token("color.action.quiet.hover") }}
      selectedStyle={{ backgroundColor: token("color.selection.surface") }}
      style={[{ backgroundColor: token("color.surface.panel"), alignSelf: "stretch", cursor: "pointer" }, props.style]}>
      {props.children}
    </NativeButton>
  );
}

export function SearchResultRow(props: {
  label: string;
  description?: string;
  icon: GlyphArtwork;
  stacked?: boolean;
  selected?: boolean;
  selectionColor?: string;
  testID?: string;
  onPress: () => void;
  onHover?: () => void;
  viewRef?: (view: ViewRef | null) => void;
}) {
  const selection = () => props.selectionColor ?? token("color.action.neutral.surfaceHover");
  const stacked = () => props.stacked && Boolean(props.description);
  const title = () => <Text style={{ ...textRecipe("type.body.md"), color: token("color.content.primary"),
    flexShrink: 0, maxWidth: stacked() || !props.description ? "100%" : "62%", numberOfLines: 1,
    textOverflow: "ellipsis" }}>{props.label}</Text>;
  return <View ref={node => props.viewRef?.(node)} role="option" testID={props.testID} accessibilityLabel={props.label}
    accessibilityDescription={props.description} accessibilityState={{ selected: props.selected }}
    // Revealing a keyboard selection can scroll a different row under a stationary
    // pointer. Controlled rows follow actual pointer motion and paint one selection.
    onPress={props.onPress} onMouseMove={props.onHover}
    hoverStyle={props.onHover ? undefined : { backgroundColor: selection() }} focusVisibleStyle={focusPaint()}
    style={{ flexDirection: "row", alignItems: stacked() ? "flex-start" : "center", gap: space(3),
      minWidth: 0, minHeight: sizeToken("control.height.md"), paddingHorizontal: space(3), paddingVertical: space(2),
      borderRadius: sizeToken("radius.md"), borderCurve: "continuous", backgroundColor: props.selected ? selection() : "transparent",
      cursor: "pointer", ...pressTransition() }}>
    <View style={{ width: space(4), height: useAppearance().scaleText?.(space(5)) ?? space(5), flexShrink: 0,
      alignItems: "center", justifyContent: "center" }}>
      <Glyph paths={props.icon} size={space(4) - 1} tone={props.selected ? "default" : "muted"} />
    </View>
    <View style={{ flex: 1, minWidth: 0, flexDirection: stacked() ? "column" : "row",
      alignItems: stacked() ? "stretch" : "baseline", gap: stacked() ? sizeToken("border.width.default") * 2 : space(2) }}>
      {title()}
      <If when={props.description}>{description => <Text
        style={{ ...textRecipe("type.label.sm", "type.body.md.lineHeight"), color: token("color.content.muted"),
          flex: stacked() ? undefined : 1, minWidth: 0, numberOfLines: stacked() ? 2 : 1, textOverflow: "ellipsis" }}>
        {description()}
      </Text>}</If>
    </View>
  </View>;
}

type StatusTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";
const pill = (name: string) => sizeToken(`control.statusPill.${name}`);

export function StatusPill(props: {
  label: string;
  tone?: StatusTone;
  leading?: JSX.Element;
  live?: boolean;
  emphasis?: boolean;
  compact?: boolean;
  shape?: "pill" | "rounded";
  appearance?: "status" | "badge";
  surface?: "canvas" | "chrome";
  bordered?: boolean;
  accessibilityLabel?: string;
  labelStyle?: StyleProp<TextStyle>;
  style?: StyleProp<ViewStyle>;
}) {
  const tone = () => props.tone ?? "neutral";
  const badge = () => props.appearance === "badge";
  const chrome = () => props.surface === "chrome";
  const bordered = () => props.bordered ?? (badge() && tone() !== "neutral" && (tone() !== "accent" || !chrome()));
  const fontSize = () => {
    const base = sizeToken("type.meta.fontSize");
    return useAppearance().scaleText?.(base) ?? base;
  };
  const color = (part: "content" | "surface" | "border"): string => {
    if (tone() === "neutral") return token({ content: "color.content.secondary", surface: "color.action.neutral.surface", border: "color.border.subtle" }[part]);
    if (tone() === "accent") {
      if (badge() && chrome()) {
        return token({ content: "color.focus.ring", surface: "color.selection.surface", border: "color.field.border" }[part]);
      }
      const accentSurface = useAppearance().tokens["color.accent.surfaceSubtle"];
      if (badge() && part === "surface" && typeof accentSurface === "string") return accentSurface;
      if (part === "surface") return `color-mix(in srgb, ${token("color.accent.default")} 12%, transparent)`;
      return token(part === "content" ? "color.accent.default" : "color.accent.borderSubtle");
    }
    return token(`color.status.${tone()}.${part === "content" && props.emphasis ? "emphasis" : part}`);
  };
  return (
    <View accessibilityLabel={props.accessibilityLabel} accessibilityLiveRegion={props.live ? "polite" : undefined} style={[{
      flexDirection: "row", alignItems: "center", justifyContent: "center", flexShrink: 0, maxWidth: "100%",
      alignSelf: badge() ? undefined : "flex-start", gap: pill("gap"), borderCurve: "continuous",
      borderRadius: props.shape === "rounded" ? sizeToken(props.compact ? "radius.xs" : "radius.sm") : pill("radius"),
      paddingHorizontal: badge() ? (props.compact ? space(1) + 1 : space(2) - 1) : pill("paddingInline") - (props.compact ? 1 : 0),
      paddingVertical: pill("paddingBlock") - (props.compact ? 1 : 0),
      borderWidth: bordered() ? sizeToken("border.width.default") : 0,
      borderColor: bordered() ? color("border") : undefined,
      backgroundColor: color("surface"),
    }, props.style]}>
      <If when={props.leading != null}>
        <View style={{ flexShrink: 0, width: pill("iconSize"), height: pill("iconSize"), alignItems: "center", justifyContent: "center" }}>
          {props.leading}
        </View>
      </If>
      <TextLabel size={fontSize()} lineHeight={fontSize() * sizeToken("type.statusPill.lineHeight")}
        weight={String(sizeToken("type.meta.fontWeight")) as TextStyle["fontWeight"]}
        style={[{ color: color("content"), flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis",
          letterSpacing: fontSize() * sizeToken("type.meta.letterSpacing") }, props.labelStyle]}>
        {props.label}
      </TextLabel>
    </View>
  );
}

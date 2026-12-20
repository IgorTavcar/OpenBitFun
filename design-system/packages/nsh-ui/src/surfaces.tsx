import type { GlyphArtwork } from "./appearance";
import { View, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { Glyph, sizeToken, TextLabel, token, useAppearance } from "./appearance";

export function cardFrameStyle(props: { radius?: number; surface?: "panel" | "raised" | "subtle" | "transparent";
  border?: "default" | "subtle" | "none" } = {}): ViewStyle {
  return {
    borderRadius: props.radius ?? sizeToken("layout.card.radiusMd"), borderCurve: "continuous",
    borderWidth: props.border === "none" ? 0 : sizeToken("border.width.default"),
    borderColor: token(props.border === "default" ? "color.border.default" : "color.border.subtle"),
    backgroundColor: props.surface === "transparent" ? "transparent" : token(`color.surface.${props.surface ?? "raised"}`),
  };
}

export function overlayFrameStyle(kind: "menu" | "dialog", appearance = useAppearance()): ViewStyle {
  return {
    borderRadius: sizeToken(`overlay.${kind}.surfaceRadius`, appearance),
    borderCurve: "continuous",
    borderWidth: sizeToken("border.width.default", appearance),
    borderColor: token(kind === "menu" ? "color.border.default" : "color.border.subtle", appearance),
    backgroundColor: token(kind === "menu" ? "color.surface.panel" : "color.surface.raised", appearance),
    boxShadow: token(kind === "menu" ? "shadow.menu" : "shadow.overlay", appearance),
  };
}

export function CardSurface(props: { appearance?: "raised" | "plain" | "subtle"; children?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ minWidth: 0, padding: 16, gap: 12,
    ...cardFrameStyle({ radius: sizeToken("radius.lg"), surface: props.appearance === "plain" ? "transparent" : props.appearance,
      border: props.appearance === "plain" ? "none" : "subtle" }),
  }, props.style]}>{props.children}</View>;
}

export function AlertSurface(props: { title: string; message: string; tone: "info" | "success" | "warning" | "danger";
  icon: GlyphArtwork; actions?: JSX.Element; style?: StyleProp<ViewStyle> }) {
  return <View role={props.tone === "danger" || props.tone === "warning" ? "alert" : "region"} accessibilityLabel={props.title}
    style={[{ flexDirection: "row", gap: 12, padding: 12, minWidth: 0, borderWidth: 1,
      borderRadius: Number.parseFloat(token("radius.md")), borderColor: token(`color.status.${props.tone}.border`),
      backgroundColor: token(`color.status.${props.tone}.surface`) }, props.style]}>
    <Glyph paths={props.icon} tone={props.tone} size={16} />
    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
      <TextLabel size={13} weight="600">{props.title}</TextLabel>
      <TextLabel tone="secondary" size={13}>{props.message}</TextLabel>
    </View>
    {props.actions}
  </View>;
}

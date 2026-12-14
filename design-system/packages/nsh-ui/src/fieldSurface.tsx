import { signal, View, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { Input, type InputProps } from "nsh/base";
import { space, textRecipe, sizeToken, token } from "./appearance";
import { useFieldSurface } from "./formLayout";

/** Paint inside a centred row without clipping its input, focus or press target. */
export function ControlBackground(props: {
  maxHeight: number;
  style: ViewStyle;
  testID?: string;
}) {
  return <View accessibilityElementsHidden testID={props.testID} style={{
    position: "absolute", left: 0, right: 0, alignSelf: "center",
    height: "100%", maxHeight: props.maxHeight, boxSizing: "border-box", pointerEvents: "none",
    borderCurve: "continuous", ...props.style,
  }} />;
}

/** Editor or input hosted inside a composed control surface. */
export function FieldInput(props: InputProps) {
  return <Input {...props} style={[textRecipe("type.label.md"), {
    minWidth: 0, color: token("color.content.primary"), placeholderColor: token("color.field.placeholder"),
    caretColor: token("color.accent.default"),
  }, props.style]} />;
}

export function FieldSurface(props: {
  appearance?: "field" | "soft" | "embedded" | "panel";
  shape?: "field" | "pill";
  disabled?: boolean;
  invalid?: boolean;
  focusShadow?: string;
  surfaceHeight?: number;
  onPressPadding?: () => void;
  children?: JSX.Element;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const kind = () => props.appearance ?? "field";
  const embedded = () => kind() === "embedded";
  const panel = () => kind() === "panel";
  const ambient = () => kind() === "field" && useFieldSurface() === "ambient";
  const interactive = () => !props.disabled && !embedded();
  const inset = () => props.surfaceHeight !== undefined && !embedded() && !panel();
  const focused = signal(false);
  const radius = () => embedded() ? 0 : sizeToken(panel() ? "radius.lg" : props.shape === "pill" ? "radius.pill" : "radius.base");
  const border = (state: "border" | "borderHover" | "borderActive") =>
    token(props.invalid ? "color.status.danger.border" : `color.field.${state}`);
  const background = () => embedded() || ambient() ? "transparent" : token(panel() ? "color.surface.raised"
    : kind() === "soft" ? "color.surface.subtle" : "color.field.background");
  return <View testID={props.testID} role={props.onPressPadding ? "group" : undefined}
    onPress={interactive() ? props.onPressPadding : undefined}
    focusable={props.onPressPadding ? false : undefined} style={[{
    boxSizing: "border-box", minWidth: 0, flexDirection: panel() ? "column" : "row",
    alignItems: panel() ? "stretch" : "center", gap: panel() ? 0 : space(2),
    paddingHorizontal: embedded() || panel() ? 0 : space(2),
    borderWidth: embedded() || inset() ? 0 : sizeToken("border.width.default"), borderColor: border("border"),
    borderRadius: radius(),
    borderCurve: "continuous", backgroundColor: inset() ? "transparent" : background(), boxShadow: panel() ? token("shadow.menu") : undefined,
  }, props.style]}
    onFocusIn={inset() ? () => focused.set(true) : undefined}
    onFocusOut={inset() ? () => focused.set(false) : undefined}
    hoverStyle={interactive() && !inset() ? {
      borderColor: border("borderHover"), backgroundColor: kind() === "field" && !ambient() ? token("color.field.backgroundHover") : background(),
    } : undefined}
    focusWithinStyle={interactive() && !inset() ? { borderColor: border("borderActive"), boxShadow: props.focusShadow } : undefined}>
    <If when={inset() ? props.surfaceHeight : undefined}>{height =>
      <ControlBackground maxHeight={height()} style={{
        borderWidth: sizeToken("border.width.default"), borderRadius: radius(), backgroundColor: background(),
        borderColor: border(focused() && interactive() ? "borderActive" : "border"),
        boxShadow: focused() && interactive() ? props.focusShadow : undefined,
      }} />
    }</If>
    {props.children}
  </View>;
}

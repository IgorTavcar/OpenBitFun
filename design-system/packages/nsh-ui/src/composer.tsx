import { computed, View, type JSX, type StyleProp, type ViewRef, type ViewStyle } from "nsh";
import type { InputProps } from "nsh/base";
import { sizeToken, space, textRecipe, token } from "./appearance";
import { FieldInput } from "./fieldSurface";

type SurfaceProps = Parameters<typeof ComposerSurface>[0];
type BarProps = { children?: JSX.Element; label?: string; style?: StyleProp<ViewStyle>; testID?: string };

export function ComposerInput(props: InputProps) {
  return <FieldInput {...props} style={[textRecipe("type.flow.control"), { minWidth: 0, backgroundColor: "transparent",
    color: token("color.content.primary"), placeholderColor: token("color.field.placeholder"), caretColor: token("color.accent.default"),
  }, props.style]} />;
}

export function ComposerContextBar(props: BarProps) {
  return <View testID={props.testID} accessibilityLabel={props.label} style={[{ flexDirection: "row", alignItems: "center",
    gap: space(2), minHeight: sizeToken("control.chatComposer.controlHeight") + space(2), paddingHorizontal: space(4), minWidth: 0,
  }, props.style]}>{props.children}</View>;
}

export function ComposerToolbar(props: BarProps) {
  return <View role={props.label ? "toolbar" : undefined} testID={props.testID} accessibilityLabel={props.label}
    style={[{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: sizeToken("control.composer.toolbarGap") }, props.style]}>
    {props.children}
  </View>;
}

export function ComposerDivider(props: { style?: StyleProp<ViewStyle> } = {}) {
  return <View accessibilityElementsHidden style={[{ width: 1, height: sizeToken("control.composer.dividerBlockSize"),
    flexShrink: 0, backgroundColor: token("color.border.subtle") }, props.style]} />;
}

export function Composer(props: SurfaceProps & { toolbar?: JSX.Element; contextBar?: JSX.Element; queue?: JSX.Element }) {
  return <View style={{ gap: sizeToken("control.composer.toolbarGap"), width: "100%", minWidth: 0 }}>
    {props.queue}
    <View style={{ borderRadius: sizeToken("control.composer.surfaceRadius"),
      backgroundColor: props.contextBar != null ? token("color.action.neutral.surface") : undefined }}>
      {props.contextBar}
      <ComposerSurface {...props} endActions={props.endActions ?? props.toolbar} />
    </View>
  </View>;
}

export function ComposerSurface(props: {
  editor: JSX.Element;
  header?: JSX.Element;
  startActions?: JSX.Element;
  endActions?: JSX.Element;
  attachmentStrip?: JSX.Element;
  compact?: boolean;
  variant?: "chat" | "form";
  dragging?: boolean;
  invalid?: boolean;
  paint?: {
    surface: string;
    border: string;
    hoverBorder: string;
    focusBorder: string;
    dragFill: string;
    dragBorder: string;
    shadow: string;
    hoverShadow?: string;
    focusShadow?: string;
    borderless?: boolean;
  };
  style?: StyleProp<ViewStyle>;
  bodyStyle?: StyleProp<ViewStyle>;
  editorStyle?: StyleProp<ViewStyle>;
  surfaceRef?: (view: ViewRef | null) => void;
  testID?: string;
}) {
  // Reading a JSX slot again creates another view and can replace the live button ref.
  const startActions = computed(() => props.startActions);
  const leading = () => startActions() != null;
  const gap = () => sizeToken(props.compact ? "control.chatComposer.compactGap" : "control.composer.toolbarGap");
  const paddingInline = () => props.compact ? sizeToken("control.chatComposer.compactPaddingInline") : space(3);
  const paddingBlock = () => props.compact ? sizeToken("control.chatComposer.compactPaddingBlock") : space(2) + 2;
  const minimumHeight = () => props.compact ? sizeToken("control.chatComposer.compactHeight") : 88;
  const trackHeight = () => sizeToken("control.chatComposer.compactTrackHeight");
  const editorHeight = () => 34;
  const borderless = () => Boolean(props.paint?.borderless) && !props.dragging && !props.invalid;
  const border = (state: "border" | "hoverBorder" | "focusBorder", fallback: string) => {
    if (props.dragging) return props.paint?.dragBorder ?? token("color.accent.default");
    if (props.invalid) return token("color.status.danger.border");
    return props.paint?.[state] ?? token(fallback);
  };
  return <View ref={view => props.surfaceRef?.(view)} testID={props.testID}
    style={[{
      width: "100%", minWidth: 0, boxSizing: "border-box",
      borderRadius: sizeToken("control.composer.surfaceRadius"), borderCurve: "continuous",
      overflow: "hidden",
      borderWidth: borderless() ? 0 : sizeToken("border.width.default"),
      borderColor: border("border", "color.composer.border"),
      backgroundColor: props.dragging ? props.paint?.dragFill ?? token("color.accent.surfaceSubtle")
        : props.paint?.surface ?? token("color.surface.raised"),
      boxShadow: props.paint?.shadow ?? token("shadow.composer"),
    }, props.style]}
    hoverStyle={props.paint
      ? borderless()
        ? { boxShadow: props.paint.hoverShadow ?? props.paint.focusShadow ?? props.paint.shadow }
        : { borderColor: border("hoverBorder", "color.border.strong") }
      : undefined}
    focusWithinStyle={borderless()
      ? { boxShadow: props.paint?.focusShadow ?? props.paint?.shadow }
      : {
        borderColor: border("focusBorder", "color.field.borderActive"),
        boxShadow: props.paint?.focusShadow ?? (props.paint ? undefined : token("shadow.lg")),
      }}>
    {props.header}
    <View style={[{
      width: "100%", minWidth: 0, minHeight: minimumHeight(), boxSizing: "border-box",
      display: "grid", alignItems: "center", gap: gap(),
      gridTemplateColumns: `${leading() ? "auto " : ""}minmax(0, 1fr)${props.compact ? " auto" : ""}`,
      gridTemplateRows: props.compact ? `minmax(${trackHeight()}px, auto)` : `minmax(${editorHeight()}px, 1fr) auto`,
      paddingHorizontal: paddingInline(), paddingVertical: paddingBlock(),
    }, props.bodyStyle]}>
      {/* The editor stays mounted when the controls move to the second row. */}
      <View style={[{ minWidth: 0, gridRow: 1, gridColumn: leading() ? props.compact ? 2 : "1 / 3" : 1,
        alignSelf: props.compact ? "center" : "stretch", justifyContent: props.compact ? "center" : "flex-start",
        padding: props.compact ? undefined : sizeToken("control.composer.editorPadding"),
        minHeight: props.compact ? trackHeight() : editorHeight() }, props.editorStyle]}>
        {props.attachmentStrip}
        {props.editor}
      </View>
      <If when={leading()}>
        <ComposerToolbar style={{ gridRow: props.compact ? 1 : 2, gridColumn: 1, justifySelf: "start", gap: 0, minHeight: trackHeight() }}>
          {startActions()}
        </ComposerToolbar>
      </If>
      <ComposerToolbar style={{ gridRow: props.compact ? 1 : 2, gridColumn: 1 + Number(leading()) + Number(Boolean(props.compact)),
        gap: 0, minHeight: trackHeight(), justifyContent: "flex-end" }}>
        {props.endActions}
      </ComposerToolbar>
    </View>
  </View>;
}

import { context, Text, View, type JSX, type StyleProp, type ViewRef, type ViewStyle } from "nsh";
import { focusPaint, Glyph, selectedRowFontWeight, sizeToken, space, textRecipe, token, useAppearance, type GlyphArtwork } from "./appearance";
import { controlPaintTransition } from "./controlPaint";
import { tactileActiveStyle } from "./motion";

const FieldGroupInset = context(0);
const FieldControlWidth = context<number | undefined>(undefined);
const FieldAccessibleLabel = context<string | undefined>(undefined);
const FieldSurfaceMode = context<"default" | "ambient">("default");
export const FieldControlRail = context(false);
export const useFieldLabel = FieldAccessibleLabel;
export const useFieldSurface = FieldSurfaceMode;

export function FieldAccessibilityProvider(props: { label?: string; children?: JSX.Element }) {
  return <FieldAccessibleLabel.Provider value={props.label ?? FieldAccessibleLabel()}>{props.children}</FieldAccessibleLabel.Provider>;
}

export function fieldRowInset(compact: boolean, appearance = useAppearance()) {
  return sizeToken(compact ? "space.4" : "layout.fieldGroup.rowPaddingInline", appearance);
}

export const fieldInlineRowStyle = { flexDirection: "row", alignItems: "center", alignContent: "center" } as const;

type FormSectionHeadingProps = {
  title?: string;
  description?: string;
  leading?: JSX.Element;
  extra?: JSX.Element;
  inline?: boolean;
  compact?: boolean;
  selectable?: boolean;
};

export function FormSectionHeader(props: FormSectionHeadingProps) {
  return <View selectable={props.selectable && Boolean(props.title || props.description)} style={{ flexDirection: "column", minWidth: 0,
    gap: sizeToken("layout.formSection.titleDescriptionGap"),
    paddingHorizontal: props.inline ? fieldRowInset(Boolean(props.compact)) : undefined,
    paddingTop: props.inline ? space(2) : undefined, paddingBottom: props.inline ? space(1) : undefined }}>
    <If when={props.leading || props.title || props.extra != null}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", minWidth: 0,
        columnGap: sizeToken("layout.formSection.headerGap"), rowGap: space(2) }}>
        {props.leading}
        <If when={props.title}>
          <Text role="header" style={{
            ...textRecipe(props.inline ? "type.label.md" : "type.heading.section"),
            color: token(props.inline ? "color.content.secondary" : "color.content.primary"),
            flexGrow: 1, flexShrink: 1, minWidth: 0,
          }}>{props.title}</Text>
        </If>
        <If when={props.extra != null}>
          <View style={{ ...fieldInlineRowStyle, flexWrap: "wrap", gap: space(3), minWidth: 0,
            maxWidth: "100%", flexShrink: 0, marginLeft: "auto" }}>{props.extra}</View>
        </If>
      </View>
    </If>
    <If when={props.description}>
      <Text style={{ ...textRecipe("type.body.sm"),
        color: token("color.content.primary"), maxWidth: 600 }}>{props.description}</Text>
    </If>
  </View>;
}

export interface FormSectionProps extends FormSectionHeadingProps {
  notice?: JSX.Element;
  accessibilityLabel?: string;
  anchorRef?: (node: ViewRef | null) => void;
  bodyPadding?: number;
  flush?: boolean;
  controlWidth?: number;
  fieldSurface?: "default" | "ambient";
  bodyStyle?: StyleProp<ViewStyle>;
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}

export function FormSection(props: FormSectionProps) {
  const inset = () => props.flush ? 0 : props.bodyPadding ?? (props.inline ? 0 : space(3) + space(1) / 2);
  return <View ref={node => props.anchorRef?.(node)} accessibilityLabel={props.accessibilityLabel}
    style={[{ minWidth: 0, gap: props.inline ? 0 : props.compact ? space(3) : sizeToken("layout.formSection.gap") }, props.style]}>
    <If when={props.title || props.description || props.extra || props.leading}>
      <FormSectionHeader title={props.title} description={props.description} extra={props.extra} leading={props.leading}
        inline={props.inline} compact={props.compact} selectable={props.selectable} />
    </If>
    {props.notice}
    <View style={[{ minWidth: 0, padding: inset(),
      borderRadius: props.inline ? undefined : sizeToken("layout.fieldGroup.radius"), borderCurve: "continuous",
      backgroundColor: props.inline ? undefined : token("color.field.groupBackground"),
      overflow: props.inline ? undefined : "hidden" }, props.bodyStyle]}>
      <FieldGroupInset.Provider value={inset()}>
        <FieldControlWidth.Provider value={props.controlWidth}>
          <FieldSurfaceMode.Provider value={props.fieldSurface ?? FieldSurfaceMode()}>{props.children}</FieldSurfaceMode.Provider>
        </FieldControlWidth.Provider>
      </FieldGroupInset.Provider>
    </View>
  </View>;
}

export function FieldChoiceRow(props: {
  label: string;
  description?: string;
  icon?: GlyphArtwork;
  accessibilityLabel?: string;
  selected: boolean;
  disabled?: boolean;
  divider?: boolean;
  onPress: () => void;
}) {
  const labelStyle = () => textRecipe("type.body.md");
  const lineHeight = () => labelStyle().lineHeight;
  const iconSize = () => space(4);
  return <View role="button" accessibilityLabel={props.accessibilityLabel ?? props.label}
    accessibilityState={{ selected: props.selected, disabled: props.disabled }}
    disabled={props.disabled} onPress={props.onPress} focusVisibleStyle={focusPaint(-2)}
    hoverStyle={props.disabled ? undefined : { backgroundColor: token("color.action.neutral.surfaceHover") }}
    activeStyle={props.disabled ? undefined : tactileActiveStyle(0.985)}
    style={{ ...fieldInlineRowStyle, position: "relative", minHeight: space(12),
      paddingHorizontal: space(4), paddingVertical: props.description ? space(3) : space(1),
      opacity: props.disabled ? 0.5 : 1, cursor: props.disabled ? undefined : "pointer",
      userSelect: "none", ...controlPaintTransition() }}>
    <If when={props.divider}>
      <View style={{ position: "absolute", top: 0, right: 0, left: space(4) + (props.icon ? iconSize() + space(3) : 0),
        height: sizeToken("border.width.default"), backgroundColor: token("color.border.subtle"), pointerEvents: "none" }} />
    </If>
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "flex-start", gap: space(3) }}>
      <If when={props.icon}>{icon =>
        <View style={{ height: lineHeight(), flexShrink: 0, justifyContent: "center" }}>
          <Glyph paths={icon()} size={iconSize()} tone="muted" />
        </View>
      }</If>
      <View style={{ flex: 1, minWidth: 0, gap: sizeToken("border.width.default") * 2 }}>
        <Text style={{ ...labelStyle(), color: token("color.content.primary"), fontWeight: props.selected ? selectedRowFontWeight() : "400" }}>{props.label}</Text>
        <If when={props.description}>{description =>
          <Text style={{ ...textRecipe("type.label.sm", "type.body.md.lineHeight"),
            color: token("color.content.muted"), fontWeight: "400" }}>{description()}</Text>
        }</If>
      </View>
      <View style={{ width: iconSize(), height: lineHeight(), alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <If when={props.selected}><Glyph paths="check" size={sizeToken("control.icon.sizeSm")} tone="accent" /></If>
      </View>
    </View>
  </View>;
}

export interface FieldRowProps {
  label: string;
  description?: string;
  labelTone?: "danger";
  labelLeading?: JSX.Element;
  labelTrailing?: JSX.Element;
  headerExtra?: JSX.Element;
  accessibilityLabel?: string;
  testID?: string;
  onPress?: () => void;
  disabled?: boolean;
  expanded?: boolean;
  compact?: boolean;
  selectable?: boolean;
  stacked?: boolean;
  wrap?: boolean;
  divider?: boolean;
  topDivider?: boolean;
  padding?: number;
  controlWidth?: number;
  controlAlign?: "end" | "stretch";
  descriptionTabular?: boolean;
  controlStyle?: StyleProp<ViewStyle>;
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}

export function FieldRow(props: FieldRowProps) {
  const controlWidth = () => props.controlWidth ?? FieldControlWidth();
  const fill = () => props.controlAlign === "stretch";
  const stacked = () => props.stacked || (props.wrap !== false && props.compact && (Boolean(props.description) || controlWidth() !== undefined || fill()));
  // NSH JSX getters mount their children. Read the control slot just once.
  const hasControl = "children" in props;
  const label = () => <Text style={{ ...textRecipe("type.label.selected"), flexShrink: 1,
    color: token(props.labelTone === "danger" ? "color.status.danger.content" : "color.content.primary") }}>{props.label}</Text>;
  const heading = () => <View selectable={props.selectable && !props.onPress && Boolean(props.description)}
    style={{ flexGrow: stacked() && !props.headerExtra ? 0 : 1, flexShrink: 1,
      flexBasis: !stacked() && props.wrap !== false && hasControl ? 150 : undefined,
      minWidth: 0, gap: sizeToken("layout.formSection.titleDescriptionGap") }}>
    <If when={"labelLeading" in props || "labelTrailing" in props} else={label()}>
      <View style={{ ...fieldInlineRowStyle, gap: space(1), minWidth: 0 }}>
        <If when={"labelLeading" in props}>
          <View style={{ marginRight: space(2), flexShrink: 0 }}>{props.labelLeading}</View>
        </If>
        {label()}{props.labelTrailing}
      </View>
    </If>
    <If when={props.description}><Text style={{ ...textRecipe("type.support", "type.modifier.leading.support.lineHeight"),
      color: token("color.content.secondary"), fontVariant: props.descriptionTabular ? ["tabular-nums"] : undefined,
      maxWidth: hasControl ? 450 : undefined }}>{props.description}</Text></If>
  </View>;
  return <View testID={props.testID} role={props.onPress ? "button" : "group"} accessibilityLabel={props.accessibilityLabel ?? props.label}
    accessibilityState={props.onPress ? { disabled: props.disabled, expanded: props.expanded } : undefined}
    disabled={props.disabled} onPress={props.onPress}
    style={[{ position: "relative", minHeight: space(12), marginHorizontal: -FieldGroupInset(),
      cursor: props.onPress && !props.disabled ? "pointer" : undefined, userSelect: props.onPress ? "none" : undefined,
      paddingHorizontal: fieldRowInset(Boolean(props.compact)),
      paddingVertical: props.padding ?? (props.description || stacked() ? sizeToken("layout.fieldGroup.rowPaddingBlock") : space(1)),
      ...(stacked() ? { flexDirection: "column", alignItems: "stretch" } as const : fieldInlineRowStyle),
      flexWrap: !stacked() && props.wrap !== false ? "wrap" : undefined,
      columnGap: props.compact ? space(3) : sizeToken("layout.field.horizontalGapWide"), rowGap: space(2),
      ...controlPaintTransition() }, props.style]}
    hoverStyle={props.disabled ? undefined : { backgroundColor: token("color.action.quiet.hover") }}
    focusVisibleStyle={props.onPress ? focusPaint(-sizeToken("focus.width")) : undefined}>
    <If when={props.topDivider || props.divider !== false}>
      <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, pointerEvents: "none",
        borderTopWidth: props.topDivider ? sizeToken("border.width.default") : 0,
        borderBottomWidth: props.divider === false ? 0 : sizeToken("border.width.default"), borderColor: token("color.border.subtle") }} />
    </If>
    <If when={stacked() && Boolean(props.headerExtra)} else={heading()}>
      <View style={{ ...fieldInlineRowStyle, flexWrap: "wrap", justifyContent: "space-between", columnGap: space(3), rowGap: space(2), minWidth: 0 }}>
        {heading()}<View style={{ ...fieldInlineRowStyle, gap: space(2), flexShrink: 0 }}>{props.headerExtra}</View>
      </View>
    </If>
    <If when={hasControl}>
      <View style={[{ flexDirection: props.stacked ? "column" : "row", flexWrap: props.stacked || props.wrap === false ? undefined : "wrap",
        alignItems: props.stacked ? "stretch" : "center", justifyContent: props.stacked || fill() ? "flex-start" : "flex-end",
        flexShrink: 1, minWidth: 0, width: stacked() ? "100%" : controlWidth(),
        maxWidth: stacked() || (props.compact && props.wrap !== false) ? "100%" : "60%",
        marginLeft: stacked() ? undefined : "auto", gap: space(2) }, props.controlStyle]}>
        <FieldControlRail.Provider value={stacked() || (controlWidth() !== undefined && fill())}>
          <FieldAccessibilityProvider label={props.label}>{props.children}</FieldAccessibilityProvider>
        </FieldControlRail.Provider>
      </View>
    </If>
  </View>;
}

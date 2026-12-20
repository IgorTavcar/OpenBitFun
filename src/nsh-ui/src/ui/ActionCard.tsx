import { Text, View, type ViewRef } from "nsh";
import { designTokens } from "../generated/designTokens";
import { designControlColors, palette, textStyle } from "../theme";
import { Icon, type IconName } from "./icons";
import { pressTransition } from "./motion";
import { focusRingStyle } from "./primitives";

const metrics = designTokens.metrics.actionCard;

export function ActionCard(props: {
  label: string;
  detail?: string;
  description?: string;
  icon: IconName;
  iconColor?: string;
  compact?: boolean;
  selected?: boolean;
  disabled?: boolean;
  testID: string;
  multilineDetail?: boolean;
  onPress: () => void;
  onHover?: () => void;
  viewRef?: (node: ViewRef | null) => void;
}) {
  const selection = () => designControlColors()?.rowSelection ?? palette().panelHover;
  return (
    <View ref={node => props.viewRef?.(node)} role={props.selected === undefined ? "button" : "option"}
      testID={props.testID} accessibilityLabel={props.label}
      accessibilityDescription={[props.detail, props.description].filter(Boolean).join("\n") || undefined}
      accessibilityState={{ selected: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress} onMouseEnter={props.onHover}
      style={{
        flexDirection: "row", alignItems: "center", gap: metrics.gap, minWidth: 0,
        minHeight: props.compact ? metrics.compactHeight : metrics.minHeight,
        paddingHorizontal: metrics.paddingInline, paddingVertical: metrics.paddingBlock,
        borderRadius: metrics.radius, borderCurve: "continuous", outlineWidth: 1, outlineOffset: -1,
        outlineColor: props.selected ? palette().border : "transparent",
        backgroundColor: props.selected ? selection() : designControlColors()?.actionCardSurface ?? palette().surfaceSubtle,
        cursor: props.disabled ? "not-allowed" : "pointer", ...pressTransition(),
      }}
      hoverStyle={{ backgroundColor: designControlColors()?.neutralActionHover ?? palette().panelHover, outlineColor: palette().border }}
      activeStyle={{ backgroundColor: designControlColors()?.neutralActionPressed ?? palette().panelHover }}
      disabledStyle={{ opacity: designControlColors()?.disabledOpacity ?? 0.55 }}
      focusVisibleStyle={focusRingStyle()}>
      <View style={{ width: metrics.leadingSize, height: metrics.leadingSize, flexShrink: 0,
        alignItems: "center", justifyContent: "center" }}>
        <Icon name={props.icon} size={metrics.iconSize} color={props.iconColor ?? palette().textSecondary} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: metrics.contentGap }}>
        <Text style={{
          ...textStyle("sectionTitle", { color: props.disabled ? designControlColors()?.buttonContentDisabled ?? palette().textMuted : palette().text }),
          numberOfLines: 1, textOverflow: "ellipsis",
        }}>{props.label}</Text>
        <If when={props.detail}>
          {detail => <Text style={{ ...textStyle("caption"), numberOfLines: props.multilineDetail ? 2 : 1,
            textOverflow: "ellipsis" }}>{detail()}</Text>}
        </If>
        <If when={props.description}>
          {description => <Text style={{ ...textStyle("body"), color: palette().textSecondary,
            numberOfLines: 4, textOverflow: "ellipsis" }}>{description()}</Text>}
        </If>
      </View>
    </View>
  );
}

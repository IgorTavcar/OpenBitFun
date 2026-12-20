import { View, computed, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { focusPaint, sizeToken, token } from "./appearance";
import { Icon } from "./icon";
import { MOTION_DURATION, pressTransition, tactileActiveStyle } from "./motion";
import { resolveTooltipElement } from "./tooltipBubble";

export type IconCircleVariant = "primary" | "subtle" | "solid" | "accent" | "warm" | "ghost";

export interface IconCircleButtonProps {
  icon: string;
  palette?: IconCirclePalette;
  hitSlop?: number;
  focusVisibleStyle?: ViewStyle;
  size?: number;
  iconSize?: number;
  variant?: IconCircleVariant;
  disabled?: boolean;
  tooltip?: string | JSX.Element;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  onPress: () => void;
}

export interface IconCirclePalette {
  actionPrimaryBg: string;
  actionPrimaryHover: string;
  actionPrimaryBorder: string;
  actionPrimaryFg: string;
  actionSolid: string;
  actionSolidHover: string;
  actionSolidFg: string;
  brandWarm: string;
  brandWarmFg: string;
  buttonSecondaryBg: string;
  buttonSecondaryHover: string;
  surfaceSubtle: string;
  border: string;
  borderStrong: string;
  textSecondary: string;
}

function defaultPalette(): IconCirclePalette {
  return {
    actionPrimaryBg: token("color.action.primary.background"),
    actionPrimaryHover: token("color.action.primary.hover"),
    actionPrimaryBorder: token("color.action.primary.background"),
    actionPrimaryFg: token("color.action.primary.content"),
    actionSolid: token("color.accent.default"),
    actionSolidHover: token("color.accent.hover"),
    actionSolidFg: token("color.content.inverse"),
    brandWarm: token("color.status.warning.surface"),
    brandWarmFg: token("color.status.warning.content"),
    buttonSecondaryBg: token("color.action.neutral.surface"),
    buttonSecondaryHover: token("color.action.neutral.surfaceHover"),
    surfaceSubtle: token("color.surface.subtle"),
    border: token("color.border.default"),
    borderStrong: token("color.border.strong"),
    textSecondary: token("color.content.secondary"),
  };
}

function circlePaint(variant: IconCircleVariant, palette: IconCirclePalette) {
  switch (variant) {
    case "primary":
    case "solid":
      return { background: palette.actionPrimaryBg, hover: palette.actionPrimaryHover,
        border: palette.actionPrimaryBorder, hoverBorder: palette.actionPrimaryBorder, ink: palette.actionPrimaryFg };
    case "accent":
      return { background: palette.actionSolid, hover: palette.actionSolidHover,
        border: "transparent", hoverBorder: "transparent", ink: palette.actionSolidFg };
    case "warm":
      return { background: palette.brandWarm, hover: palette.brandWarm,
        border: palette.brandWarm, hoverBorder: palette.brandWarm, ink: palette.brandWarmFg };
    case "ghost":
      return { background: "transparent", hover: palette.surfaceSubtle,
        border: "transparent", hoverBorder: "transparent", ink: palette.textSecondary };
    case "subtle":
      return { background: palette.buttonSecondaryBg, hover: palette.buttonSecondaryHover,
        border: palette.border, hoverBorder: palette.borderStrong, ink: palette.textSecondary };
  }
}

export function IconCircleButton(props: IconCircleButtonProps) {
  const variant = () => props.variant ?? "subtle";
  const paint = computed(() => circlePaint(variant(), props.palette ?? defaultPalette()));
  return (
    <View
      role="button"
      disabled={props.disabled}
      hitSlop={props.hitSlop ?? ((props.size ?? 30) < 26 ? 4 : undefined)}
      tooltip={resolveTooltipElement(props.tooltip)}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      style={[
        {
          boxSizing: "border-box",
          width: props.size ?? 30,
          height: props.size ?? 30,
          flexShrink: 0,
          borderRadius: sizeToken("radius.pill"),
          borderWidth: 1,
          borderColor: paint().border,
          backgroundColor: paint().background,
          alignItems: "center",
          justifyContent: "center",
          cursor: props.disabled ? "not-allowed" : "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        },
        props.style,
      ]}
      hoverStyle={{ backgroundColor: paint().hover, borderColor: paint().hoverBorder, opacity: variant() === "warm" ? 0.92 : 1 }}
      activeStyle={tactileActiveStyle(0.96)}
      focusVisibleStyle={props.focusVisibleStyle ?? focusPaint()}
      disabledStyle={{ opacity: variant() === "primary" ? 0.34 : 0.44 }}
    >
      <Icon
        name={props.icon}
        size={props.iconSize ?? 15}
        tint={paint().ink}
      />
    </View>
  );
}

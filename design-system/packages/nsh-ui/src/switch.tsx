import { signal, Text, View, type TextStyle, type ViewProps, type ViewStyle } from "nsh";
import { focusPaint, sizeToken, space, token, useAppearance } from "./appearance";
import { MOTION_DURATION, motionReduced, paintTransition } from "./motion";

export interface SwitchProps {
  value?: boolean;
  defaultValue?: boolean;
  label?: string;
  accessibilityLabel?: string;
  accessibilityDescription?: string;
  testID?: string;
  disabled?: boolean;
  onChange?: (value: boolean) => void;
  metrics?: {
    trackWidth: number;
    trackHeight: number;
    thumbSize: number;
    thumbInset: number;
    thumbTravel: number;
  };
  radius?: number;
  gap?: number;
  trackColor?: string;
  thumbColor?: string;
  disabledOpacity?: number;
  hitSlop?: ViewProps["hitSlop"];
  style?: ViewStyle;
  trackStyle?: ViewStyle;
  thumbStyle?: ViewStyle;
  labelStyle?: TextStyle;
  focusVisibleStyle?: ViewStyle;
}

export function Switch(props: SwitchProps) {
  const current = signal(Boolean(props.defaultValue));
  const checked = () => props.value ?? current();
  const measure = (name: keyof NonNullable<SwitchProps["metrics"]>) => props.metrics?.[name] ?? sizeToken(`control.switch.${name}`);
  const radius = () => props.radius ?? sizeToken("radius.pill");
  return (
    <View role="switch" testID={props.testID} disabled={props.disabled} hitSlop={props.hitSlop}
      accessibilityLabel={props.accessibilityLabel ?? props.label} accessibilityDescription={props.accessibilityDescription}
      accessibilityState={{ checked: checked(), disabled: Boolean(props.disabled) }}
      onPress={() => {
        if (props.disabled) return;
        const next = !checked();
        if (props.value === undefined) current.set(next);
        props.onChange?.(next);
      }}
      style={[{
        flexDirection: "row", alignItems: "center", flexShrink: props.label ? 1 : 0, minWidth: 0, gap: props.gap ?? space(2),
        cursor: props.disabled ? "not-allowed" : "pointer", userSelect: "none",
      }, props.style]} focusVisibleStyle={props.focusVisibleStyle ?? focusPaint()} disabledStyle={{ opacity: props.disabledOpacity ?? 0.5 }}>
      <View style={[{
        boxSizing: "border-box", width: measure("trackWidth"), height: measure("trackHeight"), flexShrink: 0,
        borderRadius: radius(), padding: measure("thumbInset"),
        backgroundColor: props.trackColor ?? token(checked() ? "color.control.switch.trackChecked" : "color.control.switch.track"),
        flexDirection: "row", alignItems: "center",
        ...paintTransition(MOTION_DURATION.fast),
      }, props.trackStyle]}>
        <View style={[{
          width: measure("thumbSize"), height: measure("thumbSize"), borderRadius: radius(),
          backgroundColor: props.thumbColor ?? token("color.control.switch.thumb"),
          transform: [{ translateX: checked() ? measure("thumbTravel") : 0 }],
          transitionProperty: motionReduced() ? "none" : "transform",
          transitionDuration: motionReduced() ? 0 : MOTION_DURATION.base,
          transitionTimingFunction: "spring(520, 38)",
        }, props.thumbStyle]} />
      </View>
      <If when={props.label ?? ""}>
        {label => <Text style={[props.labelStyle ?? { color: token("color.content.primary"), fontFamily: useAppearance().fontFamily,
          fontSize: sizeToken("type.label.md.fontSize") }, { flexShrink: 1, minWidth: 0 }]}>{label()}</Text>}
      </If>
    </View>
  );
}

import type { StyleProp, ViewStyle } from "nsh";
import { Progress, Slider } from "nsh/base";

export function ProgressBar(props: {
  value: number;
  accessibilityLabel?: string;
  accessibilityValueText?: string;
  height: number;
  radius: number;
  color: string;
  trackColor: string;
}) {
  return (
    <Progress value={props.value} accessibilityLabel={props.accessibilityLabel}
      accessibilityValue={props.accessibilityValueText === undefined
        ? undefined : { min: 0, max: 100, now: props.value, text: props.accessibilityValueText }}
      trackStyle={{ height: props.height, borderRadius: props.radius, backgroundColor: props.trackColor }}
      indicatorStyle={{ height: props.height, borderRadius: props.radius, backgroundColor: props.color }} />
  );
}

export function RangeSlider(props: {
  value: number;
  min: number;
  max: number;
  step?: number;
  accessibilityLabel: string;
  disabled?: boolean;
  testID?: string;
  color: string;
  trackColor: string;
  radius: number;
  style?: StyleProp<ViewStyle>;
  onChange?: (value: number) => void;
  onCommit?: (value: number) => void;
  indicatorStyle?: StyleProp<ViewStyle>;
  trackStyle?: StyleProp<ViewStyle>;
  rangeStyle?: StyleProp<ViewStyle>;
  thumbStyle?: StyleProp<ViewStyle>;
}) {
  const locked = () => props.max <= props.min;
  return (
    <Slider accessibilityLabel={props.accessibilityLabel} testID={props.testID} value={props.value}
      min={props.min} max={locked() ? props.min + 1 : props.max} step={props.step ?? 0}
      disabled={props.disabled || locked()} style={[{ height: 18 }, props.style]}
      trackStyle={[{ height: 6, borderRadius: props.radius, backgroundColor: props.trackColor }, props.trackStyle]}
      indicatorStyle={props.indicatorStyle}
      rangeStyle={[{ height: 6, borderRadius: props.radius, backgroundColor: props.color }, props.rangeStyle]}
      thumbStyle={[{ width: 14, height: 14, borderRadius: props.radius, backgroundColor: props.color }, props.thumbStyle]}
      onChange={event => { if (typeof event.value === "number") props.onChange?.(event.value); }}
      onChangeEnd={event => { if (typeof event.value === "number") props.onCommit?.(event.value); }} />
  );
}

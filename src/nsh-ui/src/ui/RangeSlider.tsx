import type { StyleProp, ViewStyle } from "nsh";
import { RangeSlider as SharedRangeSlider } from "../../../../design-system/packages/nsh-ui/src/progress";
import { palette, radii } from "../theme";

export function RangeSlider(props: {
  value: number;
  min: number;
  max: number;
  step?: number;
  accessibilityLabel: string;
  disabled?: boolean;
  testID?: string;
  color?: string;
  style?: StyleProp<ViewStyle>;
  onChange?: (value: number) => void;
  onCommit: (value: number) => void;
}) {
  return (
    <SharedRangeSlider {...props} radius={radii.pill} color={props.color ?? palette().accent} trackColor={palette().border} />
  );
}

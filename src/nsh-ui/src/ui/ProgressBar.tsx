import { ProgressBar as SharedProgressBar } from "../../../../design-system/packages/nsh-ui/src/progress";
import { palette, radii, space } from "../theme";

export function ProgressBar(props: {
  value: number;
  accessibilityLabel?: string;
  accessibilityValueText?: string;
  size?: "sm" | "md";
  color?: string;
  trackColor?: string;
}) {
  return (
    <SharedProgressBar {...props} height={props.size === "sm" ? 3 : space.chip} radius={radii.pill}
      color={props.color ?? palette().accent} trackColor={props.trackColor ?? palette().surfaceTertiary} />
  );
}

import { platform, shadersAvailable, View, type JSX, type ViewStyle } from "nsh";
import { palette } from "../../theme";

export const phoneGlassStyle = {
  glassEffect: "regular",
  backdropFilter: "blur(24px)",
  borderCurve: "continuous",
} satisfies ViewStyle;

export type PhoneMaterialTone = "canvas" | "chrome" | "surface" | "overlay";

interface PhoneMaterialProps {
  tone?: PhoneMaterialTone;
  style?: ViewStyle;
  accessibilityLabel?: string;
  testID?: string;
  children?: JSX.Element;
}

/**
 * One material policy for the phone shell. iOS and the web use the existing
 * blur pipeline when it is available. Android keeps the same translucent
 * surface without assuming a blur implementation, and every platform has an
 * opaque themed fallback.
 */
export function PhoneMaterial(props: PhoneMaterialProps): JSX.Element {
  const tone = () => props.tone ?? "chrome";
  const backgroundColor = () => {
    if (tone() === "canvas") return palette().canvas;
    if (tone() === "overlay") return palette().glassOverlayBg;
    if (tone() === "surface") return palette().glassSurface;
    return palette().glassChromeBg;
  };
  const blurSupported = () =>
    tone() !== "canvas" && (platform.os === "ios" || platform.os === "web") && shadersAvailable();

  return (
    <View
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      style={{
        backgroundColor: backgroundColor(),
        ...(blurSupported() ? { backdropFilter: "blur(20px) saturate(1.2)" } : {}),
        ...props.style,
      }}
    >
      {props.children}
    </View>
  );
}

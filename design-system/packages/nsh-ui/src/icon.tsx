import { Image, View, type StyleProp, type ViewStyle } from "nsh";
import { Glyph, ink, sizeToken, token, type GlyphArtwork, type Tone } from "./appearance";
import { iconSource, iconStrokeWidth } from "./iconArtwork";

export { iconNames, iconSvgMarkup, isLibraryIconName, type LibraryIconName } from "./iconArtwork";

type IconScale = "2xs" | "xs" | "sm" | "md" | "lg";
type IconTone = Tone | "inherit" | "primary" | "disabled";
const iconSizes = { "2xs": "size2xs", xs: "sizeXs", sm: "sizeSm", md: "sizeMd", lg: "sizeLg" } as const;

export function Icon(props: { name?: string; paths?: GlyphArtwork; label?: string; size?: number | IconScale;
  tone?: IconTone; tint?: string; strokeWidth?: number; filled?: boolean; style?: StyleProp<ViewStyle>; testID?: string }) {
  const length = () => typeof props.size === "number" ? props.size : sizeToken(`control.icon.${iconSizes[props.size ?? "lg"]}`);
  const width = () => props.strokeWidth ?? iconStrokeWidth(length());
  const color = () => {
    const tone = props.tone;
    return props.tint ?? token(tone === "disabled" ? "color.content.disabled" : !tone || tone === "inherit" || tone === "primary"
      ? "color.content.primary" : ink[tone]);
  };
  return <View testID={props.testID} role={props.label ? "image" : undefined} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}
    style={[{ width: length(), height: length(), flexShrink: 0, alignItems: "center", justifyContent: "center", pointerEvents: "none" }, props.style]}>
    <If when={props.paths} else={<If when={iconSource(props.name, width(), props.filled)}>{url => <Image src={url()} accessibilityElementsHidden
      style={{ width: length(), height: length(), tintColor: props.name === "turn" || props.name === "progress-25" ? props.tint : color(), objectFit: "contain" }} />}</If>}>
      {glyph => <Glyph paths={glyph()} size={length()} color={color()} width={width()} />}
    </If>
  </View>;
}

type NamedIconProps = Omit<Parameters<typeof Icon>[0], "name" | "paths">;
export function SessionIcon(props: NamedIconProps) { return <Icon {...props} name="session" />; }
export function LayersPlusIcon(props: NamedIconProps) { return <Icon {...props} name="layers-plus" />; }

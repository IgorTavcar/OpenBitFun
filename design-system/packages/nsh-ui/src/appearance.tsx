import { computed, fontScale, Image, pixelRatio, platform, Text, context, type ImageProps, type JSX, type StyleProp, type TextStyle, type ViewStyle } from "nsh";
import { iconSource, type LibraryIconName } from "./iconArtwork";

export interface UiAppearance {
  tokens: Readonly<Record<string, string | number>>;
  fontFamily: string;
  monospace: string;
  scaleText?: (size: number) => number;
  artwork?: { solidMark?: ImageProps["src"]; appIcon?: ImageProps["src"] };
}

const AppearanceContext = context<() => UiAppearance | null>(() => null);

function AppearanceProvider(props: { value: UiAppearance | null; children?: JSX.Element }) {
  // Resolve inherited appearance before installing this provider, and keep
  // the value reactive when the system scheme or app preference changes.
  const read = computed(() => props.value);
  read();
  return <AppearanceContext.Provider value={read}>{props.children}</AppearanceContext.Provider>;
}

export const UiTheme = Object.assign(() => AppearanceContext()(), { Provider: AppearanceProvider });

export function DesignSystemProvider(props: { appearance: UiAppearance; children: JSX.Element }) {
  return <UiTheme.Provider value={props.appearance}>{props.children}</UiTheme.Provider>;
}

export const ThemeRoot = DesignSystemProvider;

export function useAppearance(): UiAppearance {
  const appearance = UiTheme();
  if (!appearance) throw new Error("A UI appearance is required");
  return appearance;
}

export function token(name: string, appearance = useAppearance()): string {
  const value = appearance.tokens[name];
  if (typeof value !== "string") throw new Error(`Missing OpenBitFun design token ${name}`);
  return value;
}

export function sizeToken(name: string, appearance = useAppearance()): number {
  const value = appearance.tokens[name];
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const length = Number.parseFloat(value);
    if (Number.isFinite(length)) return value.endsWith("rem") ? length * 16 : length;
  }
  throw new Error(`Missing OpenBitFun dimension token ${name}`);
}

export const space = (step: number) => sizeToken(`space.${step}`);

/**
 * For slots that need a numerical height (native editors, tab indicators).
 * NSH applies the OS text multiplier to type, but not to layout dimensions.
 * Round the slot out to a device pixel. Keep the text's lineHeight unscaled.
 */
export function lineBoxHeight(lineHeight: number, scale = fontScale(), density = pixelRatio()): number {
  return Math.ceil(lineHeight * scale * density) / density;
}

export type UiFontWeight = "400" | "500" | "600" | "700";

export type UiFontWeightMapper = (
  normalized: UiFontWeight,
  targetOs: string,
) => UiFontWeight | undefined;

let uiFontWeightOverride: UiFontWeightMapper | undefined;

/**
 * Registers an optional sans-serif weight mapper for bundled desktop UI fonts
 * (for example Sarasa UI SC on Windows/Linux, which ships 400 Regular,
 * 600 SemiBold, and 700 Bold — where SemiBold carries Source Han Sans Medium's
 * stroke weight — so 500 maps cleanly to 600 instead of collapsing to 400).
 */
export function setUiFontWeightOverride(mapper: UiFontWeightMapper | undefined): void {
  uiFontWeightOverride = mapper;
}

/**
 * Normalizes a sans-serif UI font weight for the active OS font stack.
 *
 * Windows' built-in CJK UI faces (`Microsoft YaHei UI` / `Microsoft JhengHei UI`)
 * only ship `400` (Regular) and `700` (Bold), whereas `Segoe UI` / `Segoe UI Variable`
 * also render `500` (Medium) and `600` (Semibold). When no bundled desktop UI
 * weight mapper is active on Windows, snapping non-mono UI weights (`500 -> 400`,
 * `600 -> 700`) keeps mixed Latin and CJK balanced while leaving macOS, Linux,
 * mobile, web, and monospace (`Fira Code`) unchanged.
 */
export function uiFontWeight(
  weight: TextStyle["fontWeight"] | number | undefined,
  targetOs: string = platform.os,
): TextStyle["fontWeight"] {
  const raw = weight == null ? "400" : String(weight);
  const normalized = (raw === "normal" ? "400" : raw === "bold" ? "700" : raw) as UiFontWeight;
  const overridden = uiFontWeightOverride?.(normalized, targetOs);
  if (overridden !== undefined) return overridden;
  if (targetOs !== "windows") return normalized as TextStyle["fontWeight"];
  if (normalized === "500") return "400";
  if (normalized === "600") return "700";
  return normalized as TextStyle["fontWeight"];
}

/**
 * Font weight for selected/active rows in menus, pickers, and choice lists that
 * distinguish selection by weight (`"500"` vs `"400"` on Apple/system Linux,
 * `"600"` with bundled Sarasa UI SC, and `"700"` on Windows system CJK fonts
 * which lack both 500 and 600 faces).
 */
export function selectedRowFontWeight(targetOs: string = platform.os): UiFontWeight {
  const overridden = uiFontWeightOverride?.("500", targetOs);
  if (overridden !== undefined) return overridden;
  return targetOs === "windows" ? "700" : "500";
}

export function textRecipe(role: string, leading = `${role}.lineHeight`): TextStyle {
  const { fontFamily, scaleText } = useAppearance();
  const base = sizeToken(`${role}.fontSize`);
  const fontSize = scaleText?.(base) ?? base;
  const rawWeight = String(sizeToken(`${role}.fontWeight`)) as TextStyle["fontWeight"];
  return { fontFamily, fontSize, lineHeight: Math.round(fontSize * sizeToken(leading)),
    fontWeight: role.startsWith("type.code.") ? rawWeight : uiFontWeight(rawWeight),
    letterSpacing: fontSize * sizeToken(`${role}.letterSpacing`) };
}

export function focusPaint(offset = sizeToken("focus.offset")): ViewStyle {
  return { outlineColor: token("color.focus.ring"), outlineWidth: sizeToken("focus.width"), outlineOffset: offset };
}

export type Tone = "default" | "secondary" | "muted" | "accent" | "success" | "warning" | "danger" | "info";

export const ink: Record<Tone, string> = {
  default: "color.content.primary",
  secondary: "color.content.secondary",
  muted: "color.content.muted",
  accent: "color.accent.default",
  success: "color.status.success.content",
  warning: "color.status.warning.content",
  danger: "color.status.danger.content",
  info: "color.status.info.content",
};

export function TextLabel(props: {
  children?: JSX.Element;
  tone?: Tone;
  size?: number;
  lineHeight?: number;
  weight?: TextStyle["fontWeight"];
  heading?: number;
  mono?: boolean;
  style?: StyleProp<TextStyle>;
  testID?: string;
}) {
  return (
    <Text testID={props.testID} role={props.heading ? "header" : undefined} accessibilityLevel={props.heading}
      style={[{
        fontFamily: props.mono ? useAppearance().monospace : useAppearance().fontFamily,
        color: token(ink[props.tone ?? "default"]), fontSize: props.size ?? 14,
        fontWeight: props.mono ? (props.weight ?? "400") : uiFontWeight(props.weight ?? "400"),
        lineHeight: props.lineHeight ?? Math.round((props.size ?? 14) * 1.5),
        flexShrink: 0, userSelect: "text",
      }, props.style]}>
      {props.children}
    </Text>
  );
}

export type GlyphArtwork = readonly string[] | LibraryIconName;

const pathSources = new Map<string, string>();

function pathsSource(paths: readonly string[], strokeWidth: number): string {
  const width = Number.isFinite(strokeWidth) && strokeWidth > 0 ? strokeWidth : 2;
  const key = `${width}:${paths.join("|")}`;
  const cached = pathSources.get(key);
  if (cached) return cached;
  const shapes = paths.map(path => `<path d="${path}"/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${shapes}</svg>`;
  const url = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  pathSources.set(key, url);
  return url;
}

export function Glyph(props: {
  paths: GlyphArtwork;
  size: number;
  tone?: Tone;
  color?: string;
  width?: number;
}) {
  const color = computed(() => props.color ?? token(ink[props.tone ?? "default"]));
  const src = () => typeof props.paths === "string"
    ? iconSource(props.paths as LibraryIconName, props.width)
    : pathsSource(props.paths, props.width ?? 2);
  return <Image accessibilityElementsHidden src={src()}
    style={{ width: props.size, height: props.size, flexShrink: 0, objectFit: "contain", tintColor: color(), pointerEvents: "none" }} />;
}

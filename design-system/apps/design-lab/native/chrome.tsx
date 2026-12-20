import { Image, View, type JSX, type StyleProp, type TextStyle } from "nsh";
import { Link, TextLabel, token, type LibraryIconName } from "@openbitfun/nsh-ui";
import brandMark from "./.nsh/lab-mark.png";
import type { LabTranslate } from "../src/nativeLabContract";
import type { FoundationSectionId } from "../src/foundationChapters";

export const icons = {
  search: "search",
  menu: "menu",
  close: "xmark",
  sun: "sun",
  moon: "moon",
  settings: "sliders",
  arrow: "arrow-right",
  external: "arrow-up-right",
  contrast: "contrast",
  grid: "layout-grid",
  chevronUp: "chevron-up",
  chevronDown: "chevron-down",
  layers: "layers",
  palette: "palette",
  blocks: "mini-app",
  book: "book-open",
  code: "file-code",
  shield: "shield",
  file: "file-text",
  house: "home",
  braces: "braces",
  spark: "spark",
  phone: "smartphone",
  window: "browser",
  tabs: "panels-top-left",
  panels: "sidebar-left",
  terminal: "square-terminal",
  chat: "message-square",
  bot: "agent",
  pointer: "mouse-pointer",
  switch: "switch",
  play: "play",
  pause: "pause",
  stop: "stop",
  download: "download",
} as const satisfies Record<string, LibraryIconName>;

export const labFont = '"IBM Plex Mono", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", "Hiragino Sans GB", sans-serif';
export const size = (name: string) => {
  const value = token(name).trim();
  const number = Number.parseFloat(value);
  return value.endsWith("rem") ? number * 16 : value.endsWith("em") ? number * 16 : number;
};
export const space = (value: number) => size(`space.${value}`);

export function LabText(props: {
  role: string;
  heading?: number;
  tone?: "secondary" | "muted";
  chrome?: boolean;
  strong?: boolean;
  lines?: number;
  style?: StyleProp<TextStyle>;
  children?: JSX.Element;
}) {
  const type = () => `type.${props.role}`;
  const tracking = () => {
    const value = token(`${type()}.letterSpacing`);
    return value.endsWith("em") ? Number.parseFloat(value) * size(`${type()}.fontSize`) : Number.parseFloat(value);
  };
  return (
    <TextLabel heading={props.heading} tone={props.tone} size={size(`${type()}.fontSize`)}
      lineHeight={size(`${type()}.lineHeight`) * size(`${type()}.fontSize`)}
      weight={props.strong ? "700" : size(`${type()}.fontWeight`)}
      style={[{
        fontFamily: props.chrome ? labFont : token(`${type()}.fontFamily`), letterSpacing: tracking(),
        flexShrink: props.lines ? 1 : undefined,
        numberOfLines: props.lines, textOverflow: props.lines ? "ellipsis" : undefined, minWidth: 0,
      }, props.style]}>
      {props.children}
    </TextLabel>
  );
}

export interface LabNavigationProps {
  url: string;
  page: string;
  component?: string;
  chapter?: FoundationSectionId;
  t: LabTranslate;
  navigate: (hash: string) => void;
}

export function Wordmark(props: { nav: LabNavigationProps }) {
  return (
    <Link label="OpenBitFun Design" href={props.nav.url + "#overview"} onOpen={() => props.nav.navigate("#overview")}
      style={{ flexDirection: "row", alignItems: "center", gap: space(3), flexShrink: 1, minWidth: 0 }}>
      <Image src={brandMark} accessibilityElementsHidden
        style={{ width: 28, height: 28, flexShrink: 0, tintColor: token("color.content.primary") }} />
      <TextLabel size={25} lineHeight={25} weight="500" style={{
        fontFamily: labFont, letterSpacing: -1.25, numberOfLines: 1, textOverflow: "ellipsis",
      }}>OpenBitFun</TextLabel>
    </Link>
  );
}

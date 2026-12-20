import type { ThemeDataName } from "@openbitfun/theme-openbitfun";
import type { DesignLabLocale, TranslateParams } from "./i18n/core.mjs";
import type { MessageKey } from "./i18n/messages";
import type { NativePage } from "./labRouting";
import type { searchDestinations } from "./labSearch";
import type { TokenDrafts } from "./token-editor/model";

export type LabTranslate = (key: MessageKey, params?: TranslateParams) => string;

export interface NativeLabState {
  appearance: LabAppearance;
  drafts: number;
  locale: DesignLabLocale;
  text: Partial<Record<MessageKey, string>>;
  tokens: Record<string, string>;
}

export interface LabAppearance {
  colorScheme: "light" | "dark";
  contrast: "standard" | "high";
  density: "compact" | "comfortable" | "touch";
}

export function themeDataName({ colorScheme, contrast }: LabAppearance): ThemeDataName {
  if (contrast === "high") return colorScheme === "dark" ? "highContrastDark" : "highContrastLight";
  return colorScheme;
}

export type NativeSearchResult = Pick<ReturnType<typeof searchDestinations>[number], "detail" | "icon" | "label"> & {
  hash: string;
};

export interface NativeLabBoot {
  url: string;
  page: NativePage;
  hash?: string;
  tokenDrafts?: TokenDrafts;
  state: NativeLabState;
}

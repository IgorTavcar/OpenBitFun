import {
  themeTokenCatalog,
  type ThemeDataName,
  type ThemeTokenCatalogEntry,
} from "@openbitfun/theme-openbitfun";
import {
  referenceColorCatalog,
  referenceColorScales,
  type ReferenceColorScaleName,
} from "@openbitfun/theme-openbitfun/authoring";
import type { MessageKey } from "./i18n/messages";

export type ColorSection = "semantic" | "scale" | "palette" | "mapping";
export type SemanticColorGroup =
  | "surface"
  | "content"
  | "action"
  | "accent"
  | "border"
  | "field"
  | "control"
  | "focus"
  | "status";

export const semanticColorTokens = themeTokenCatalog.filter(
  (token): token is ThemeTokenCatalogEntry => token.type === "color",
);

export const semanticGroupOrder: readonly SemanticColorGroup[] = [
  "surface",
  "content",
  "action",
  "accent",
  "border",
  "field",
  "control",
  "focus",
  "status",
];

const coreSemanticNames = [
  "color.surface.canvas",
  "color.surface.panel",
  "color.surface.subtle",
  "color.surface.raised",
  "color.content.primary",
  "color.content.secondary",
  "color.content.muted",
  "color.content.disabled",
  "color.action.primary.background",
  "color.action.primary.hover",
  "color.action.primary.pressed",
  "color.action.primary.content",
] as const;

export const groupLabelKeys: Readonly<Record<SemanticColorGroup, MessageKey>> = {
  accent: "colors.group.accent",
  action: "colors.group.action",
  border: "colors.group.border",
  content: "colors.group.content",
  control: "colors.group.control",
  field: "colors.group.field",
  focus: "colors.group.focus",
  status: "colors.group.status",
  surface: "colors.group.surface",
};

export const groupEnglishLabels: Readonly<Record<SemanticColorGroup, string>> = {
  accent: "Accent",
  action: "Action",
  border: "Border",
  content: "Content",
  control: "Control",
  field: "Field",
  focus: "Focus",
  status: "Status",
  surface: "Surface",
};

export const coreDescriptionKeys: Readonly<Partial<Record<string, MessageKey>>> = {
  "color.action.primary.background": "colors.description.actionBackground",
  "color.action.primary.content": "colors.description.actionContent",
  "color.action.primary.hover": "colors.description.actionHover",
  "color.action.primary.pressed": "colors.description.actionPressed",
  "color.content.disabled": "colors.description.contentDisabled",
  "color.content.muted": "colors.description.contentMuted",
  "color.content.primary": "colors.description.contentPrimary",
  "color.content.secondary": "colors.description.contentSecondary",
  "color.surface.canvas": "colors.description.surfaceCanvas",
  "color.surface.panel": "colors.description.surfacePanel",
  "color.surface.raised": "colors.description.surfaceRaised",
  "color.surface.subtle": "colors.description.surfaceSubtle",
};

export const modeLabelKeys: Readonly<Record<ThemeDataName, MessageKey>> = {
  dark: "colors.mode.dark",
  highContrastDark: "colors.mode.highContrastDark",
  highContrastLight: "colors.mode.highContrastLight",
  light: "colors.mode.light",
};

export const sectionTabs: readonly { id: ColorSection; label: MessageKey }[] = [
  { id: "semantic", label: "colors.tab.semantic" },
  { id: "scale", label: "colors.tab.scale" },
  { id: "palette", label: "colors.tab.palette" },
  { id: "mapping", label: "colors.tab.mapping" },
];

export const referenceScaleNames = Object.keys(
  referenceColorScales,
) as ReferenceColorScaleName[];

export const referenceNameByValue = new Map(
  referenceColorCatalog.map((entry) => [entry.value.toLowerCase(), entry.name]),
);

export function getSemanticGroup(token: ThemeTokenCatalogEntry): SemanticColorGroup {
  if (token.name.startsWith("component.button.")) return "action";
  const segment = token.name.split(".")[1] as SemanticColorGroup | undefined;
  return segment && semanticGroupOrder.includes(segment) ? segment : "accent";
}

export function formatColorValue(value: string): string {
  return value.startsWith("#") ? value.toUpperCase() : value;
}

export function getVisibleColors(category: "all" | SemanticColorGroup, query: string, expanded: boolean) {
  const normalizedQuery = query.trim().toLowerCase();
  if (category === "all" && normalizedQuery.length === 0 && !expanded) {
    return coreSemanticNames.flatMap((name) => {
      const token = semanticColorTokens.find((candidate) => candidate.name === name);
      return token ? [token] : [];
    });
  }

  return [...semanticColorTokens]
    .filter((token) => category === "all" || getSemanticGroup(token) === category)
    .filter((token) => {
      if (!normalizedQuery) {
        return true;
      }
      const group = getSemanticGroup(token);
      return [
        token.name,
        token.cssVariable,
        group,
        groupEnglishLabels[group],
        ...Object.values(token.values),
      ].join(" ").toLowerCase().includes(normalizedQuery);
    })
    .sort((left, right) => {
      const groupDelta = semanticGroupOrder.indexOf(getSemanticGroup(left))
        - semanticGroupOrder.indexOf(getSemanticGroup(right));
      return groupDelta || left.name.localeCompare(right.name);
    });
}

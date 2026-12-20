import { componentRegistry } from "@openbitfun/nsh-ui/catalog";
import type { MessageKey } from "../i18n/messages";
import type { LabTranslate } from "../nativeLabContract";
import { getCategoryLabel, nonColorTokenCatalog, type EditableToken, type TokenCollection } from "./catalog";

export type CollectionFilter = "all" | TokenCollection;
export type CategoryFilter =
  | "all"
  | "typography"
  | "spacing"
  | "radius"
  | "shadows"
  | "motion"
  | "layers";

export const categoryFilters: readonly {
  categories: readonly string[];
  id: CategoryFilter;
}[] = [
  { categories: [], id: "all" },
  { categories: ["type", "font", "lineHeight", "letterSpacing"], id: "typography" },
  { categories: ["space", "control"], id: "spacing" },
  { categories: ["radius", "border", "layout"], id: "radius" },
  { categories: ["shadow"], id: "shadows" },
  { categories: ["motion"], id: "motion" },
  { categories: ["layer", "opacity", "focus"], id: "layers" },
];

export const categoryFilterKeys: Readonly<Record<CategoryFilter, MessageKey>> = {
  all: "tokens.filter.all",
  layers: "tokens.filter.layers",
  motion: "tokens.filter.motion",
  radius: "tokens.filter.radius",
  shadows: "tokens.filter.shadows",
  spacing: "tokens.filter.spacing",
  typography: "tokens.filter.typography",
};

export const tokenCategoryKeys: Readonly<Record<string, MessageKey>> = {
  type: "tokens.category.font",
  letterSpacing: "tokens.category.font",
  border: "tokens.category.border",
  color: "tokens.category.color",
  control: "tokens.category.control",
  focus: "tokens.category.focus",
  font: "tokens.category.font",
  layer: "tokens.category.layer",
  layout: "tokens.category.layout",
  lineHeight: "tokens.category.lineHeight",
  motion: "tokens.category.motion",
  opacity: "tokens.category.opacity",
  radius: "tokens.category.radius",
  shadow: "tokens.category.shadow",
  space: "tokens.category.space",
};

export const validationMessageKeys: Readonly<Record<string, MessageKey>> = {
  "Use a finite number.": "tokens.validation.number",
  "Use a number with px, rem, em, or %.": "tokens.validation.dimension",
  "Use a positive duration in ms or s.": "tokens.validation.duration",
  "Use a six-digit hexadecimal color.": "tokens.validation.color",
  "Use an integer from 1 to 1000.": "tokens.validation.fontWeight",
  "Use cubic-bezier(x1, y1, x2, y2).": "tokens.validation.cubicBezier",
  "Value is required.": "tokens.validation.required",
  "Value is too long.": "tokens.validation.tooLong",
};

export const tokenIdentity = (token: EditableToken) => token.collection + ":" + token.name;

const owners = new Map<string, string[]>();
for (const component of componentRegistry) {
  for (const name of component.tokens) {
    const names = owners.get(name) ?? [];
    names.push(component.name);
    owners.set(name, names);
  }
}

export const tokenOwners = (name: string): readonly string[] => owners.get(name) ?? [];
export function categoryLabel(category: string, t: LabTranslate) {
  const message = tokenCategoryKeys[category];
  return message ? t(message) : getCategoryLabel(category);
}

export function visibleWorkbenchTokens(input: { collection: CollectionFilter; category: CategoryFilter; query: string; scope: string }, t: LabTranslate) {
  const keywords = input.query.trim().toLowerCase();
  const categories = categoryFilters.find(filter => filter.id === input.category)?.categories ?? [];
  return nonColorTokenCatalog.filter(token => {
    if (input.collection !== "all" && token.collection !== input.collection) return false;
    if (categories.length && !categories.includes(token.category)) return false;
    if (input.scope !== "all" && !tokenOwners(token.name).includes(input.scope)) return false;
    if (!keywords) return true;
    return [token.name, token.cssVariable, token.type, token.category, categoryLabel(token.category, t)].join(" ").toLowerCase().includes(keywords);
  });
}

import type { SystemTokenMode } from "@openbitfun/design-tokens";
import type { ThemeDataName } from "@openbitfun/theme-openbitfun";
import {
  editableTokenCatalog,
  type EditableToken,
  type EditableTokenMode,
  type TokenCollection,
} from "./catalog";

export interface TokenEditorContext {
  density: SystemTokenMode;
  theme: ThemeDataName;
}

export interface TokenSourceChange {
  collection: TokenCollection;
  mode: EditableTokenMode;
  name: string;
  value: string;
}

export type TokenDrafts = Readonly<Record<string, string>>;

export function getActiveTokenMode(
  token: EditableToken,
  context: TokenEditorContext,
): EditableTokenMode {
  return token.collection === "system" ? context.density : context.theme;
}

export function getTokenDraftKey(
  collection: TokenCollection,
  mode: EditableTokenMode,
  name: string,
): string {
  return `${collection}:${mode}:${name}`;
}

export function getTokenValue(
  token: EditableToken,
  context: TokenEditorContext,
  drafts: TokenDrafts,
): string {
  const mode = getActiveTokenMode(token, context);
  const key = getTokenDraftKey(token.collection, mode, token.name);
  return drafts[key] ?? token.values[mode] ?? "";
}

export function serializeTokenChanges(drafts: TokenDrafts): TokenSourceChange[] {
  const changes: TokenSourceChange[] = [];

  for (const token of editableTokenCatalog) {
    for (const mode of Object.keys(token.values) as EditableTokenMode[]) {
      const key = getTokenDraftKey(token.collection, mode, token.name);
      const value = drafts[key];
      if (value !== undefined) {
        changes.push({
          collection: token.collection,
          mode,
          name: token.name,
          value,
        });
      }
    }
  }

  return changes;
}

const tokenTypes = new Map(editableTokenCatalog.map(token => [token.collection + ":" + token.name, token.type]));

export function invalidTokenChanges(changes: readonly TokenSourceChange[]) {
  return changes.filter(change => {
    const type = tokenTypes.get(change.collection + ":" + change.name);
    return !type || validateTokenValue(type, change.value) !== undefined;
  });
}

export function clearSavedTokenDrafts(drafts: TokenDrafts, saved: readonly TokenSourceChange[]): TokenDrafts {
  const remaining = { ...drafts };
  for (const { collection, mode, name, value } of saved) {
    const key = getTokenDraftKey(collection, mode, name);
    if (remaining[key] === value) delete remaining[key];
  }
  return remaining;
}

export function validateTokenValue(type: string, value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return "Value is required.";
  }
  if (trimmed.length > 512) {
    return "Value is too long.";
  }

  switch (type) {
    case "color":
      return /^#[0-9a-f]{6}$/i.test(trimmed)
        ? undefined
        : "Use a six-digit hexadecimal color.";
    case "dimension":
      return /^-?(?:\d+|\d*\.\d+)(?:px|rem|em|%)$/i.test(trimmed)
        ? undefined
        : "Use a number with px, rem, em, or %.";
    case "duration":
      return /^(?:\d+|\d*\.\d+)(?:ms|s)$/i.test(trimmed)
        ? undefined
        : "Use a positive duration in ms or s.";
    case "number":
      return Number.isFinite(Number(trimmed)) ? undefined : "Use a finite number.";
    case "fontWeight": {
      const weight = Number(trimmed);
      return Number.isInteger(weight) && weight >= 1 && weight <= 1000
        ? undefined
        : "Use an integer from 1 to 1000.";
    }
    case "cubicBezier":
      return /^cubic-bezier\(\s*-?\d*\.?\d+\s*,\s*-?\d*\.?\d+\s*,\s*-?\d*\.?\d+\s*,\s*-?\d*\.?\d+\s*\)$/i.test(trimmed)
        ? undefined
        : "Use cubic-bezier(x1, y1, x2, y2).";
    default:
      return undefined;
  }
}

// Shared styling and language-inference helpers for NSH rich text & code
// widgets (`TextView`, `DiffView`, `Editor`) aligned with OpenBitFun Tauri
// (`src/web-ui`) typography, code-block chrome, and colorblind-safe diff rails.
//
// Always call `createMarkdownStyles()`, `createDiffViewStyles()`, and
// `createEditorStyles()` inside JSX prop expressions so switching appearance
// presets or font scale repaints immediately. Results use zero-allocation
// hot-slot caches (reading `palette()` and `uiFontBasePx()` directly in the
// caller's reactive scope — never component-owned `computed()` memos that would
// be disposed on unmount) so 60fps streaming updates reuse the exact same style
// object with zero allocation churn.

import type {
  DiffViewStyles,
  EditorStyles,
  MarkdownOptions,
  TextViewCodeAction,
  TextViewStyles,
} from "nsh/base";
import { currentLocale, tr, type AppLocale } from "../i18n";
import {
  cjkTypography,
  fontMono,
  fontSans,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  textTracking,
  typeScale,
  uiFontBasePx,
  type Palette,
  uiFontWeight,
} from "../theme";

/**
 * Standard built-in code block actions for `TextView` (`copy` button on hover).
 * Uses a reactive enumerable getter for `label` so existing callers passing
 * `MARKDOWN_CODE_ACTIONS` automatically localize; prefer
 * `createMarkdownCodeActions()` inside JSX prop expressions for guaranteed
 * array-identity invalidation on live language switches.
 */
export const MARKDOWN_CODE_ACTIONS: TextViewCodeAction[] = [
  {
    id: "copy",
    get label(): string {
      return tr("common.copy");
    },
  },
];

let markdownCodeActionsCache: { locale: AppLocale; actions: TextViewCodeAction[] } | null = null;

/**
 * Memoized reactive `TextViewCodeAction[]` (`copy` button on hover) synced with
 * `currentLocale()`. Reads `currentLocale()` directly in the caller's reactive
 * scope and reuses the exact same array reference until the locale changes.
 */
export function createMarkdownCodeActions(): TextViewCodeAction[] {
  const locale = currentLocale();
  if (markdownCodeActionsCache && markdownCodeActionsCache.locale === locale) {
    return markdownCodeActionsCache.actions;
  }
  const actions: TextViewCodeAction[] = [{ id: "copy", label: tr("common.copy") }];
  markdownCodeActionsCache = { locale, actions };
  return actions;
}

/** Stable frozen options for live streaming `<TextView>` blocks (avoids prop-identity churn). */
export const STREAMING_MARKDOWN_OPTIONS: Readonly<MarkdownOptions> = Object.freeze({
  streaming: true,
});

/** Stable frozen options for finalized persisted `<TextView>` blocks. */
export const STATIC_MARKDOWN_OPTIONS: Readonly<MarkdownOptions> = Object.freeze({
  streaming: false,
});

export interface MarkdownStyleOptions {
  /** Uses denser 13px reading scale for side panels, previews, and cards. */
  compact?: boolean;
  /** Overrides the base reading font size before `textSize()` scaling. */
  baseFontSize?: number;
}

interface StyleCacheSlot<T> {
  palette: Palette;
  fontPx: number;
  fontFamily: string;
  cjk?: boolean;
  styles: T;
}

function buildMarkdownStyles(p: Palette, compact: boolean, base: number): TextViewStyles {
  const proseLineHeight = textLineHeight(base, 1.6);
  const codeBase = Math.max(11, base - 2);
  const inlineCodeBase = Math.max(11, base - 2);
  const tableBase = Math.max(12, base - 1);
  const h1Size = base + (compact ? 5 : 6);
  const h2Size = base + 3;
  const h3Size = base + 1;
  const h5Size = Math.max(12, base - 1);
  const h6Size = Math.max(11, base - 2);

  return {
    // Pass the full locale-aware UI font stack explicitly (`setTheme` keeps only
    // the first non-generic family in `font-sans`, dropping fallbacks). Drive block
    // spacing through `root.gap` and container gaps instead of `paragraph.marginBottom`.
    root: {
      color: p.text,
      fontFamily: fontSans(),
      fontSize: textSize(base),
      lineHeight: proseLineHeight,
      letterSpacing: textTracking(base),
      gap: compact ? 8 : 10,
    },
    paragraph: {
      color: p.text,
      fontSize: textSize(base),
      lineHeight: proseLineHeight,
      marginTop: 0,
      marginBottom: 0,
    },
    heading: {
      color: p.text,
      fontWeight: uiFontWeight("600"),
      marginTop: compact ? 8 : 10,
      marginBottom: 0,
      lineHeight: textLineHeight(h2Size, 1.35),
    },
    heading1: {
      fontSize: textSize(h1Size),
      fontWeight: uiFontWeight("600"),
      lineHeight: textLineHeight(h1Size, 1.28),
      letterSpacing: textTracking(h1Size),
      marginTop: compact ? 10 : 14,
      marginBottom: compact ? 2 : 2,
    },
    heading2: {
      fontSize: textSize(h2Size),
      fontWeight: uiFontWeight("600"),
      lineHeight: textLineHeight(h2Size, 1.34),
      letterSpacing: textTracking(h2Size),
      marginTop: compact ? 8 : 12,
      marginBottom: 0,
    },
    heading3: {
      fontSize: textSize(h3Size),
      fontWeight: uiFontWeight("600"),
      lineHeight: textLineHeight(h3Size, 1.38),
      letterSpacing: textTracking(h3Size),
      marginTop: compact ? 6 : 8,
      marginBottom: 0,
    },
    heading4: {
      fontSize: textSize(base),
      fontWeight: uiFontWeight("600"),
      lineHeight: textLineHeight(base, 1.42),
      letterSpacing: textTracking(base),
      marginTop: compact ? 4 : 6,
      marginBottom: 0,
    },
    heading5: {
      fontSize: textSize(h5Size),
      fontWeight: uiFontWeight("600"),
      lineHeight: textLineHeight(h5Size, 1.42),
      color: p.textSecondary,
      marginTop: compact ? 4 : 6,
      marginBottom: 0,
    },
    heading6: {
      fontSize: textSize(h6Size),
      fontWeight: uiFontWeight("600"),
      lineHeight: textLineHeight(h6Size, 1.42),
      color: p.textMuted,
      marginTop: compact ? 4 : 6,
      marginBottom: 0,
    },
    blockquote: {
      borderLeftWidth: 3,
      borderColor: p.borderStrong,
      paddingLeft: 14,
      paddingVertical: 4,
      marginTop: compact ? 2 : 4,
      marginBottom: compact ? 2 : 4,
      gap: compact ? 6 : 8,
      color: p.textSecondary,
    },
    alert: {
      borderRadius: 10,
      borderCurve: "continuous",
      borderWidth: 1,
      borderColor: p.borderSubtle,
      backgroundColor: p.surfaceTertiary,
      paddingHorizontal: 13,
      paddingVertical: 10,
      marginTop: compact ? 2 : 4,
      marginBottom: compact ? 2 : 4,
      gap: compact ? 6 : 8,
    },
    alertNote: {
      borderColor: p.accentBorder,
      backgroundColor: p.accentSoft,
    },
    alertTip: {
      borderColor: p.successBorder,
      backgroundColor: p.successSoft,
    },
    alertImportant: {
      borderColor: p.accentBorder,
      backgroundColor: p.accentSoft,
    },
    alertWarning: {
      borderColor: p.warningBorder,
      backgroundColor: p.warningSoft,
    },
    alertCaution: {
      borderColor: p.dangerBorder,
      backgroundColor: p.dangerSoft,
    },
    list: {
      marginTop: 0,
      marginBottom: 0,
      gap: compact ? 4 : 6,
    },
    orderedList: {
      marginTop: 0,
      marginBottom: 0,
      gap: compact ? space.xs + space.hair : space.sm,
    },
    unorderedList: {
      marginTop: 0,
      marginBottom: 0,
      gap: space.xs,
    },
    listItem: {
      color: p.text,
      fontSize: textSize(base),
      lineHeight: proseLineHeight,
      marginTop: 0,
      marginBottom: 0,
    },
    listItemContent: {
      gap: compact ? 4 : 6,
    },
    listMarker: {
      color: p.textMuted,
      fontSize: textSize(base),
      lineHeight: proseLineHeight,
      fontVariant: ["tabular-nums"],
    },
    taskMarker: {
      borderColor: p.borderStrong,
      borderRadius: 4,
    },
    taskMarkerChecked: {
      backgroundColor: p.accent,
      borderColor: p.accent,
      color: p.actionSolidFg,
    },
    codeBlock: {
      borderRadius: 12,
      borderCurve: "continuous",
      borderWidth: 1,
      borderColor: p.borderSubtle,
      backgroundColor: p.surfaceTertiary,
      marginTop: compact ? 2 : 4,
      marginBottom: compact ? 2 : 4,
      overflow: "hidden",
    },
    // The floating action row stays see-through so the copy button reads as part
    // of the block rather than as a bar over its first line.
    codeBlockHeader: {
      backgroundColor: "transparent",
      paddingHorizontal: 8,
      paddingVertical: 4,
    },
    codeBlockCode: {
      fontFamily: fontMono(),
      fontSize: textSize(codeBase),
      lineHeight: textLineHeight(codeBase, 1.54),
      color: p.text,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    code: {
      fontFamily: fontMono(),
      fontSize: textSize(inlineCodeBase),
      color: p.text,
      backgroundColor: p.surfaceSubtle,
      borderRadius: radii.xs,
      paddingHorizontal: space.xs,
      paddingVertical: 1,
    },
    keyboard: {
      fontFamily: fontMono(),
      fontSize: textSize(11),
      color: p.textSecondary,
      backgroundColor: p.surfaceTertiary,
      borderWidth: 1,
      borderColor: p.border,
      borderRadius: 5,
      paddingHorizontal: 5,
      paddingVertical: 1,
    },
    strong: {
      fontWeight: uiFontWeight("600"),
      color: p.text,
    },
    emphasis: {
      fontStyle: "italic",
    },
    strikethrough: {
      color: p.textMuted,
    },
    highlight: {
      backgroundColor: p.warningSoft,
      color: p.text,
      borderRadius: 3,
      paddingHorizontal: 3,
    },
    link: {
      color: p.accent,
    },
    image: {
      borderRadius: 10,
      maxWidth: "100%",
      cursor: "pointer",
    },
    math: {
      color: p.text,
    },
    mathBlock: {
      color: p.text,
      borderRadius: 10,
      borderCurve: "continuous",
      borderWidth: 1,
      borderColor: p.borderSubtle,
      backgroundColor: p.surfaceTertiary,
      paddingHorizontal: 14,
      paddingVertical: 10,
      marginTop: compact ? 2 : 4,
      marginBottom: compact ? 2 : 4,
    },
    // NSH draws top/left on the grid and right/bottom on each cell.
    // A second border or rounded clip on the scroll wrapper doubles those edges.
    table: {
      marginTop: compact ? 2 : 4,
      marginBottom: compact ? 2 : 4,
    },
    tableGrid: {
      borderColor: p.borderSubtle,
      backgroundColor: p.surfaceTertiary,
    },
    tableHead: {
      backgroundColor: p.surfaceSubtle,
    },
    tableCell: {
      borderColor: p.borderSubtle,
      fontSize: textSize(tableBase),
      lineHeight: textLineHeight(tableBase, 1.48),
      color: p.text,
    },
    tableHeaderCell: {
      fontWeight: uiFontWeight("600"),
      color: p.text,
    },
    rule: {
      borderTopWidth: 1,
      borderColor: p.borderSubtle,
      marginTop: compact ? 6 : 8,
      marginBottom: compact ? 6 : 8,
    },
    details: {
      borderRadius: 10,
      borderCurve: "continuous",
      borderWidth: 1,
      borderColor: p.borderSubtle,
      backgroundColor: p.surfaceTertiary,
      paddingHorizontal: 13,
      paddingVertical: 9,
      marginTop: compact ? 2 : 4,
      marginBottom: compact ? 2 : 4,
      gap: compact ? 6 : 8,
    },
    summary: {
      color: p.text,
      fontWeight: uiFontWeight("600"),
    },
    summaryMarker: {
      color: p.textMuted,
    },
    footnoteLabel: {
      color: p.textMuted,
      fontSize: textSize(11),
      fontVariant: ["tabular-nums"],
    },
    footnoteReference: {
      color: p.accent,
      fontSize: textSize(11),
      fontVariant: ["tabular-nums"],
    },
  };
}

let defaultMarkdownCache: StyleCacheSlot<TextViewStyles> | null = null;
let compactMarkdownCache: StyleCacheSlot<TextViewStyles> | null = null;
const customMarkdownStylesCache = new Map<string, StyleCacheSlot<TextViewStyles>>();

/**
 * Memoized reactive `TextViewStyles` tuned for chat reading ergonomics:
 * The prose size matches `typeScale.prose` and `UserBubble`, distinct H1–H6 scale,
 * container-gap rhythm (zero double spacing inside lists and quotes), hairline
 * `surfaceTertiary` code blocks/tables, and native system font inheritance.
 */
export function createMarkdownStyles(options?: MarkdownStyleOptions): TextViewStyles {
  const p = palette();
  const fontPx = uiFontBasePx();
  const fontFamily = fontMono();
  const cjk = cjkTypography();

  // Zero-allocation hot paths for default and compact styles.
  if (!options || (!options.compact && options.baseFontSize === undefined)) {
    if (
      defaultMarkdownCache &&
      defaultMarkdownCache.palette === p &&
      defaultMarkdownCache.fontFamily === fontFamily &&
      defaultMarkdownCache.fontPx === fontPx &&
      defaultMarkdownCache.cjk === cjk
    ) {
      return defaultMarkdownCache.styles;
    }
    const styles = buildMarkdownStyles(p, false, typeScale.prose);
    defaultMarkdownCache = { palette: p, fontPx, fontFamily, cjk, styles };
    return styles;
  }

  if (options.compact === true && options.baseFontSize === undefined) {
    if (
      compactMarkdownCache &&
      compactMarkdownCache.palette === p &&
      compactMarkdownCache.fontFamily === fontFamily &&
      compactMarkdownCache.fontPx === fontPx &&
      compactMarkdownCache.cjk === cjk
    ) {
      return compactMarkdownCache.styles;
    }
    const styles = buildMarkdownStyles(p, true, 13);
    compactMarkdownCache = { palette: p, fontPx, fontFamily, cjk, styles };
    return styles;
  }

  const compact = Boolean(options.compact);
  const base = options.baseFontSize ?? (compact ? 13 : typeScale.prose);
  const key = `${compact ? "c" : "d"}:${base}`;
  const cached = customMarkdownStylesCache.get(key);
  if (cached && cached.palette === p && cached.fontPx === fontPx && cached.fontFamily === fontFamily && cached.cjk === cjk) {
    return cached.styles;
  }
  const styles = buildMarkdownStyles(p, compact, base);
  if (customMarkdownStylesCache.size > 16) {
    customMarkdownStylesCache.clear();
  }
  customMarkdownStylesCache.set(key, { palette: p, fontPx, fontFamily, cjk, styles });
  return styles;
}

let diffViewStylesCache: StyleCacheSlot<DiffViewStyles> | null = null;

function buildDiffViewStyles(p: Palette): DiffViewStyles {
  return {
    side: {
      backgroundColor: p.canvas,
    },
    gutter: {
      backgroundColor: p.surfaceTertiary,
      borderRightWidth: 1,
      borderColor: p.borderSubtle,
      paddingHorizontal: 6,
    },
    lineNumber: {
      color: p.textMuted,
      fontFamily: fontMono(),
      fontSize: textSize(11),
      fontVariant: ["tabular-nums"],
    },
    lineNumberAdded: {
      color: p.diffAddRail,
      backgroundColor: p.diffAddBg,
    },
    lineNumberDeleted: {
      color: p.diffDelRail,
      backgroundColor: p.diffDelBg,
    },
    content: {
      backgroundColor: p.canvas,
      paddingHorizontal: 10,
    },
    line: {
      color: p.text,
      fontFamily: fontMono(),
      fontSize: textSize(12),
    },
    lineAdded: {
      backgroundColor: p.diffAddBg,
    },
    lineDeleted: {
      backgroundColor: p.diffDelBg,
    },
    filler: {
      backgroundColor: p.surfaceSubtle,
    },
    wordAdded: {
      backgroundColor: p.diffAddWordBg,
      borderRadius: 3,
    },
    wordDeleted: {
      backgroundColor: p.diffDelWordBg,
      borderRadius: 3,
    },
    indicatorAdded: {
      backgroundColor: p.diffAddRail,
      color: p.diffAddRail,
    },
    indicatorDeleted: {
      backgroundColor: p.diffDelRail,
      color: p.diffDelRail,
    },
    separator: {
      backgroundColor: p.surfaceTertiary,
      color: p.textMuted,
      borderTopWidth: 1,
      borderBottomWidth: 1,
      borderColor: p.borderSubtle,
      paddingHorizontal: 10,
      paddingVertical: 4,
      fontFamily: fontMono(),
      fontSize: textSize(11),
    },
    fileHeader: {
      backgroundColor: p.surfaceTertiary,
      color: p.text,
      borderBottomWidth: 1,
      borderColor: p.border,
      paddingHorizontal: 12,
      paddingVertical: 7,
      fontSize: textSize(12),
      fontWeight: uiFontWeight("600"),
    },
    lineSelected: {
      backgroundColor: p.accentSoft,
    },
  };
}

/**
 * Memoized reactive `DiffViewStyles` aligned with `src/web-ui`'s `InlineDiffPreview`:
 * theme-synced gutter (eliminating light/monochrome black-gutter bugs),
 * tabular line numbers, and colorblind-safe turquoise/coral rails and washes.
 */
export function createDiffViewStyles(): DiffViewStyles {
  const p = palette();
  const fontPx = uiFontBasePx();
  const fontFamily = fontMono();
  if (
    diffViewStylesCache &&
    diffViewStylesCache.palette === p &&
    diffViewStylesCache.fontFamily === fontFamily &&
    diffViewStylesCache.fontPx === fontPx
  ) {
    return diffViewStylesCache.styles;
  }
  const styles = buildDiffViewStyles(p);
  diffViewStylesCache = { palette: p, fontPx, fontFamily, styles };
  return styles;
}

let editorStylesCache: StyleCacheSlot<EditorStyles> | null = null;

function buildEditorStyles(p: Palette): EditorStyles {
  return {
    gutter: {
      backgroundColor: p.surfaceTertiary,
      borderRightWidth: 1,
      borderColor: p.borderSubtle,
      paddingHorizontal: 8,
    },
    lineNumber: {
      color: p.textMuted,
      fontFamily: fontMono(),
      fontSize: textSize(11),
      fontVariant: ["tabular-nums"],
    },
    activeLineNumber: {
      color: p.text,
      fontWeight: uiFontWeight("600"),
    },
    foldMarker: {
      color: p.textMuted,
    },
    content: {
      backgroundColor: p.canvas,
      paddingHorizontal: 10,
      paddingVertical: 6,
    },
    line: {
      color: p.text,
      fontFamily: fontMono(),
      fontSize: textSize(12),
    },
    activeLine: {
      backgroundColor: p.surfaceSubtle,
    },
    selection: {
      backgroundColor: p.accentSoft,
    },
    caret: {
      backgroundColor: p.accent,
    },
    indentGuide: {
      backgroundColor: p.borderSubtle,
    },
    matchingBracket: {
      borderWidth: 1,
      borderColor: p.borderFocus,
      backgroundColor: p.accentSoft,
    },
    placeholder: {
      color: p.textMuted,
    },
    searchMatch: {
      backgroundColor: p.warningSoft,
    },
    currentSearchMatch: {
      backgroundColor: p.accentSoft,
    },
    completionMenu: {
      backgroundColor: p.popoverBg,
      borderWidth: 1,
      borderColor: p.borderStrong,
      borderRadius: 10,
      boxShadow: p.shadowOverlay,
    },
    completionItem: {
      color: p.text,
      fontSize: textSize(12),
    },
    selectedCompletionItem: {
      backgroundColor: p.panelHover,
      color: p.text,
    },
  };
}

/**
 * Memoized reactive `EditorStyles` keeping gutter, active line, caret, selection,
 * and monospace rhythm in sync with the active OpenBitFun appearance preset.
 */
export function createEditorStyles(): EditorStyles {
  const p = palette();
  const fontPx = uiFontBasePx();
  const fontFamily = fontMono();
  if (
    editorStylesCache &&
    editorStylesCache.palette === p &&
    editorStylesCache.fontFamily === fontFamily &&
    editorStylesCache.fontPx === fontPx
  ) {
    return editorStylesCache.styles;
  }
  const styles = buildEditorStyles(p);
  editorStylesCache = { palette: p, fontPx, fontFamily, styles };
  return styles;
}

export { inferCodeLanguage } from "../fileSyntax";

// ── Inline figure directives (`visualize{...}`) ──────────────────────────

const VISUALIZE_START = "\uE200visualize\uE202";
const VISUALIZE_END = "\uE201";
const VISUALIZE_DIRECTIVE_RE = /\uE200visualize\uE202([\s\S]*?)\uE201/g;
const VISUALIZE_TRAILING_PARTIAL_RE = /\uE200(?:v(?:i(?:s(?:u(?:a(?:l(?:i(?:z(?:e(?:\uE202[^\uE201]*)?)?)?)?)?)?)?)?)?)?$/;
// Older model replies sometimes put the reference in a fenced code block as
// `visualize{"path":"..."}` instead of emitting the private-use marker.
// Keep accepting that form so an otherwise valid published figure is not
// reduced to a literal URI in the transcript.
const LEGACY_VISUALIZE_LINE_RE = /^\s*visualize\s*(?:\(\s*)?(\{.*\})\s*\)?\s*$/;

/** A parsed inline visualization figure reference from assistant prose. */
export interface InlineFigureDirective {
  path: string;
  slug: string;
  title?: string;
  /** The sealed HTML, when the turn carried it (`publishedFigures`). */
  source?: string;
}

const LEGACY_VISUALIZE_PREFIX = "openbitfun://current-session/artifacts/visualizations/v1/";
const CANONICAL_VISUALIZE_PREFIX = "openbitfun://current-session/artifacts/visualizations/v2/";
const MODEL_VISUALIZE_PREFIX = "artifacts/visualizations/v2/";

/** Keeps legacy figure references readable while normalizing only the exact v1 URI prefix. */
export function canonicalVisualizePath(path: string): string {
  if (path.startsWith(LEGACY_VISUALIZE_PREFIX)) {
    return `${CANONICAL_VISUALIZE_PREFIX}${path.slice(LEGACY_VISUALIZE_PREFIX.length)}`;
  }
  return path.startsWith(MODEL_VISUALIZE_PREFIX)
    ? `${CANONICAL_VISUALIZE_PREFIX}${path.slice(MODEL_VISUALIZE_PREFIX.length)}`
    : path;
}

function legacyVisualizeDirective(line: string): { path: string; title?: string; source?: string } | undefined {
  const match = line.match(LEGACY_VISUALIZE_LINE_RE);
  if (!match) return undefined;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const path = typeof record.path === "string" ? canonicalVisualizePath(record.path.trim()) : "";
    if (!path) return undefined;
    const title = typeof record.title === "string" && record.title.trim() ? record.title.trim() : undefined;
    const source = typeof record.source === "string" && record.source ? record.source : undefined;
    return { path, ...(title ? { title } : {}), ...(source ? { source } : {}) };
  } catch {
    return undefined;
  }
}

/** Returns whether a reply contains either the current or legacy figure marker. */
export function hasVisualizeDirective(text: string): boolean {
  if (!text) return false;
  if (text.includes(VISUALIZE_START)) return true;
  // Fast reject: legacy directives always carry `visualize` and a `{...}` payload on the same line.
  let pos = text.indexOf("visualize");
  if (pos < 0 || !text.includes("{")) return false;
  while (pos >= 0) {
    const lineStart = text.lastIndexOf("\n", pos) + 1;
    const rawLineEnd = text.indexOf("\n", pos);
    const lineEnd = rawLineEnd < 0 ? text.length : rawLineEnd;
    const line = text.slice(lineStart, lineEnd);
    if (line.includes("{") && legacyVisualizeDirective(line)) return true;
    if (rawLineEnd < 0) break;
    pos = text.indexOf("visualize", rawLineEnd + 1);
  }
  return false;
}

function slugFromFigurePath(path: string): string {
  const clean = path.split(/[?#]/)[0] ?? path;
  const base = clean.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? clean;
  return base.replace(/\.html?$/i, "") || "figure";
}

/**
 * Strips Private-Use `visualize{...}` directives from assistant Markdown so
 * raw PUA JSON never renders in `TextView`, returning the clean prose and any
 * parsed figure descriptors. When `streaming` is true, also hides a trailing
 * incomplete directive until its closing delimiter arrives.
 */
export function extractVisualizeDirectives(
  markdown: string,
  options?: { streaming?: boolean },
): { text: string; figures: InlineFigureDirective[] } {
  if (!markdown || !hasVisualizeDirective(markdown)) {
    return { text: markdown, figures: [] };
  }
  const figures: InlineFigureDirective[] = [];
  const seen = new Set<string>();
  let cleaned = markdown.replace(VISUALIZE_DIRECTIVE_RE, (_match, rawJson: string) => {
    try {
      const parsed: unknown = JSON.parse(rawJson.trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const path = typeof record.path === "string" ? canonicalVisualizePath(record.path.trim()) : "";
        const title = typeof record.title === "string" && record.title.trim() ? record.title.trim() : undefined;
        const source = typeof record.source === "string" && record.source ? record.source : undefined;
        if (path && !seen.has(path)) {
          seen.add(path);
          figures.push({ path, slug: slugFromFigurePath(path), ...(title ? { title } : {}), ...(source ? { source } : {}) });
        }
      }
    } catch {
      // Malformed payload is still stripped so raw Private-Use tokens never leak.
    }
    return "";
  });
  if (options?.streaming && cleaned.includes("\uE200")) {
    cleaned = cleaned.replace(VISUALIZE_TRAILING_PARTIAL_RE, "");
  }
  const legacyLines: string[] = [];
  for (const line of cleaned.split(/\r?\n/)) {
    const legacy = legacyVisualizeDirective(line);
    if (!legacy) {
      legacyLines.push(line);
      continue;
    }
    const { path, title, source } = legacy;
    if (!seen.has(path)) {
      seen.add(path);
      figures.push({ path, slug: slugFromFigurePath(path), ...(title ? { title } : {}), ...(source ? { source } : {}) });
    }
  }
  // A legacy marker is commonly the only line in a fenced block. Remove the
  // now-empty fence so the transcript does not leave a blank code card.
  cleaned = legacyLines.join("\n").replace(/(^|\n)[ \t]*```[^\n]*\n[ \t]*```(?=\n|$)/g, "$1");
  if (cleaned !== markdown) {
    cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trim();
  }
  return { text: cleaned, figures };
}

/** Fast helper that removes `visualize{...}` markers from plain text / summaries. */
export function stripVisualizeDirectives(text: string): string {
  if (!text || (!hasVisualizeDirective(text) && !text.includes(VISUALIZE_END))) return text;
  return extractVisualizeDirectives(text, { streaming: true }).text;
}

// ── Workspace-relative Markdown link resolution ─────────────────────────────

export type ResolvedMarkdownLink =
  | { kind: "external"; url: string }
  | { kind: "workspace"; path: string; line?: number; endLine?: number }
  | { kind: "ignore" };

const COMPUTER_LINK_PREFIX = "computer://";
const FILE_LINK_PREFIX = "file://";
const WORKSPACE_FOLDER_PLACEHOLDER = "{{workspaceFolder}}";
const OPENBITFUN_SCHEME_PREFIX = "openbitfun://";
const OPENBITFUN_CURRENT_SESSION_PREFIX = "openbitfun://current-session/";
const OPENBITFUN_RUNTIME_PREFIX = "openbitfun://runtime/";

export interface SessionArtifactContext {
  workspaceId?: string | null;
  sessionId?: string | null;
}

function normalizeOpenBitFunRelativePath(rawRelative: string): string | null {
  const parts = rawRelative.replace(/\\/g, "/").split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    clean.push(part);
  }
  return clean.length > 0 ? clean.join("/") : null;
}

/**
 * Rewrites `openbitfun://current-session/<rel>` into a concrete workspace-scoped
 * runtime URI (`openbitfun://runtime/<workspaceId>/sessions/<sessionId>/<rel>`)
 * when the owning session context is known, and validates `openbitfun://runtime/...`.
 * Returns `null` when an `openbitfun://` URI cannot be resolved to a runtime file.
 */
export function resolveOpenBitFunFileUri(
  rawUri: string,
  context?: SessionArtifactContext,
): { path: string; line?: number; endLine?: number } | null {
  const trimmed = rawUri.trim();
  if (!/^openbitfun:\/\//i.test(trimmed)) return null;

  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex >= 0 ? trimmed.slice(hashIndex) : "";
  const withoutHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const queryIndex = withoutHash.indexOf("?");
  const withoutQuery = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;

  const body = withoutQuery.slice(OPENBITFUN_SCHEME_PREFIX.length);
  const { path: bodyPath, line, endLine } = parseLineSuffix(body, hash);
  const normalizedUri = `${OPENBITFUN_SCHEME_PREFIX}${bodyPath}`;
  const lower = normalizedUri.toLowerCase();

  if (lower.startsWith(OPENBITFUN_RUNTIME_PREFIX)) {
    const rest = normalizedUri.slice(OPENBITFUN_RUNTIME_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) return null;
    const scope = rest.slice(0, slash).trim();
    const rel = normalizeOpenBitFunRelativePath(rest.slice(slash + 1));
    if (!scope || scope === "." || scope === ".." || !rel) return null;
    return {
      path: `${OPENBITFUN_RUNTIME_PREFIX}${scope}/${rel}`,
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }

  if (lower.startsWith(OPENBITFUN_CURRENT_SESSION_PREFIX)) {
    const sessionId = context?.sessionId?.trim();
    if (!sessionId || sessionId.includes("/") || sessionId.includes("\\") || sessionId === "." || sessionId === "..") {
      return null;
    }
    const rel = normalizeOpenBitFunRelativePath(normalizedUri.slice(OPENBITFUN_CURRENT_SESSION_PREFIX.length));
    if (!rel) return null;
    const workspaceScope = context?.workspaceId?.trim() || "current";
    return {
      path: `${OPENBITFUN_RUNTIME_PREFIX}${workspaceScope}/sessions/${sessionId}/${rel}`,
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }

  return null;
}

function normalizePosixSegments(input: string): string {
  const isAbs = input.startsWith("/");
  const parts = input.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  return `${isAbs ? "/" : ""}${stack.join("/")}` || (isAbs ? "/" : "");
}

function normalizeWindowsSegments(input: string): string {
  const normalized = input.replace(/\//g, "\\");
  const driveMatch = /^([A-Za-z]:)(.*)$/.exec(normalized);
  const drive = driveMatch ? driveMatch[1] : "";
  const rest = driveMatch ? driveMatch[2] : normalized;
  const isAbs = rest.startsWith("\\");
  const parts = rest.split("\\");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs && !drive) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  return `${drive}${isAbs ? "\\" : ""}${stack.join("\\")}` || (drive ? `${drive}\\` : "");
}

function parseLineSuffix(
  target: string,
  hash: string,
): { path: string; line?: number; endLine?: number } {
  const cleanHash = hash.replace(/^#/, "");
  const hashMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(cleanHash) ?? /^(\d+)(?:-(\d+))?$/.exec(cleanHash);
  if (hashMatch) {
    const start = Number.parseInt(hashMatch[1]!, 10);
    const end = hashMatch[2] ? Number.parseInt(hashMatch[2], 10) : undefined;
    return { path: target, line: start, ...(end !== undefined ? { endLine: end } : {}) };
  }
  const colonMatch = /:(\d+)(?::\d+)?$/.exec(target);
  if (colonMatch && colonMatch.index > 1) {
    const start = Number.parseInt(colonMatch[1]!, 10);
    return { path: target.slice(0, colonMatch.index), line: start };
  }
  return { path: target };
}

/**
 * Resolves a Markdown link target against the active workspace or document base
 * directory. External `http(s):` and `mailto:` links stay external; `file://`,
 * `computer://`, absolute paths, and relative workspace paths (`./foo.ts`,
 * `docs/a.md#L10`, `src/main.rs:42`) resolve to workspace paths using POSIX
 * semantics for remote workspaces and native separators for local Windows paths.
 */
export function resolveWorkspaceMarkdownLink(
  rawUrl: string,
  baseDirOrRoot = "",
  isRemoteWorkspace = false,
  sessionContext?: SessionArtifactContext,
): ResolvedMarkdownLink {
  const trimmed = rawUrl.trim();
  if (!trimmed || /^[?#]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { kind: "ignore" };
  }
  if (/^(https?:|mailto:)/i.test(trimmed)) {
    return { kind: "external", url: trimmed };
  }
  if (/^openbitfun:\/\//i.test(trimmed)) {
    const resolvedUri = resolveOpenBitFunFileUri(trimmed, sessionContext);
    if (!resolvedUri) return { kind: "ignore" };
    return {
      kind: "workspace",
      path: resolvedUri.path,
      ...(resolvedUri.line !== undefined ? { line: resolvedUri.line } : {}),
      ...(resolvedUri.endLine !== undefined ? { endLine: resolvedUri.endLine } : {}),
    };
  }
  // Reject unknown URI schemes (e.g. `javascript:`, `data:`) while allowing
  // Windows drive paths (`C:\...`), `file:`, and `computer://`.
  const isFileScheme = /^file:/i.test(trimmed);
  const isComputerScheme = trimmed.toLowerCase().startsWith(COMPUTER_LINK_PREFIX);
  const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isFileScheme && !isComputerScheme && !isWindowsDrive && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
    return { kind: "ignore" };
  }

  const hashIndex = trimmed.indexOf("#");
  const hash = hashIndex >= 0 ? trimmed.slice(hashIndex) : "";
  const withoutHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const queryIndex = withoutHash.indexOf("?");
  let rawPath = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;

  if (rawPath.toLowerCase().startsWith(COMPUTER_LINK_PREFIX)) {
    rawPath = rawPath.slice(COMPUTER_LINK_PREFIX.length);
  } else if (rawPath.toLowerCase().startsWith(FILE_LINK_PREFIX)) {
    rawPath = rawPath.slice(FILE_LINK_PREFIX.length);
  } else if (/^file:/i.test(rawPath)) {
    rawPath = rawPath.slice("file:".length);
  }

  if (rawPath.startsWith(WORKSPACE_FOLDER_PLACEHOLDER)) {
    rawPath = rawPath.slice(WORKSPACE_FOLDER_PLACEHOLDER.length).replace(/^[/\\]+/, "");
  }

  if (/^\/{2,}[A-Za-z]:[\\/]/.test(rawPath)) {
    rawPath = rawPath.replace(/^\/+/, "/");
  }
  if (/^\/[A-Za-z]:[\\/]/.test(rawPath)) {
    rawPath = rawPath.slice(1);
  }

  try {
    rawPath = decodeURIComponent(rawPath);
  } catch {
    // Keep undecodable sequences verbatim.
  }

  const { path: pathOnly, line, endLine } = parseLineSuffix(rawPath, hash);
  if (!pathOnly) return { kind: "ignore" };

  const useWindows = !isRemoteWorkspace && (/^[A-Za-z]:[\\/]/.test(baseDirOrRoot) || /^[A-Za-z]:[\\/]/.test(pathOnly));
  const isAbsolute = useWindows
    ? /^[A-Za-z]:[\\/]/.test(pathOnly)
    : pathOnly.startsWith("/");

  let resolved: string;
  if (isAbsolute || !baseDirOrRoot.trim()) {
    resolved = useWindows ? normalizeWindowsSegments(pathOnly) : normalizePosixSegments(pathOnly);
  } else if (useWindows) {
    const base = baseDirOrRoot.replace(/[\\/]+$/, "");
    resolved = normalizeWindowsSegments(`${base}\\${pathOnly.replace(/\//g, "\\")}`);
  } else {
    const base = baseDirOrRoot.replace(/\/+$/, "");
    resolved = normalizePosixSegments(`${base}/${pathOnly}`);
  }

  if (!resolved) return { kind: "ignore" };
  return {
    kind: "workspace",
    path: resolved,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

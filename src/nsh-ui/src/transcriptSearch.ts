// Find in conversation: every occurrence of the query in the text a reader sees
// (the user's messages and the answers), in transcript order. Pure helpers; the
// Sessions scene owns the query, the active match and scrolling to it.
//
// A transcript row is one list cell (`transcript/projection.ts`), so a match is
// addressed by row and by its ordinal inside that row's text: the count is the
// number of occurrences (not of turns), next/previous steps through them one by
// one, and the row that holds the active one is the one scrolled to.

import type { TextViewBlock, TextViewDocument, TextViewInline } from "nsh/base";
import { palette } from "./theme";

export interface TranscriptSearchMatch {
  /** The list row the occurrence is in. */
  rowKey: string;
  /** Its index in the rows, for `scrollToIndex`. */
  rowIndex: number;
  /** Which occurrence of the row's text it is (0-based). */
  ordinal: number;
}

/** What one row highlights: the needle, and which of its hits is the active match (-1: none). */
export interface SearchRowHighlight {
  needle: string;
  active: number;
}

/** A row's highlight as one string, so a cell re-renders only when its own changes. */
export function formatSearchKey(highlight: SearchRowHighlight): string {
  return `${highlight.active}|${highlight.needle}`;
}

export function parseSearchKey(key: string | undefined): SearchRowHighlight | null {
  if (!key) return null;
  const bar = key.indexOf("|");
  const needle = bar >= 0 ? key.slice(bar + 1) : "";
  return needle ? { needle, active: Number(key.slice(0, bar)) } : null;
}

/** A hit's mark: the accent's tint, the active match in the warning's (as the editor's find marks them apart). */
export function searchHitColor(active: boolean): string {
  return active ? palette().warningBorder : palette().accentBorder;
}

/** The query as it is matched: trimmed; empty matches nothing. */
export function searchNeedle(query: string): string {
  return query.trim();
}

const REGEXP_SYNTAX = /[\^$\\.*+?()[\]{}|/]/g;

/** A case-insensitive global matcher for `needle` (a literal, never a pattern). */
export function searchRegExp(needle: string): RegExp {
  return new RegExp(needle.replace(REGEXP_SYNTAX, "\\$&"), "giu");
}

/** How many times `needle` occurs in `text`, case-insensitively, without overlaps. */
export function countOccurrences(text: string, matcher: RegExp): number {
  if (!text) return 0;
  matcher.lastIndex = 0;
  let count = 0;
  while (matcher.test(text)) count += 1;
  matcher.lastIndex = 0;
  return count;
}

interface MatchingRow {
  rowKey: string;
  rowIndex: number;
  first: number;
}

/** Keep one starting offset per matching row, even for very frequent queries. */
export interface TranscriptSearchIndex {
  needle: string;
  length: number;
  rows: readonly MatchingRow[];
  rowKeys: ReadonlySet<string>;
}

/**
 * The projection reuses settled row objects while a reply streams. Keep only
 * counts for this query, so transient rows and previous queries can be freed.
 * Always rebuild offsets: newly loaded history can move every existing row.
 */
export function createTranscriptSearch<Row extends { key: string }>(
  needle: string,
  textOf: (row: Row) => string,
): (rows: readonly Row[]) => TranscriptSearchIndex {
  const counts = new WeakMap<Row, number>();
  const matcher = needle ? searchRegExp(needle) : null;
  return rows => {
    const hits: MatchingRow[] = [];
    const rowKeys = new Set<string>();
    let length = 0;
    if (matcher) {
      rows.forEach((row, rowIndex) => {
        let count = counts.get(row);
        if (count === undefined) {
          count = countOccurrences(textOf(row), matcher);
          counts.set(row, count);
        }
        if (!count) return;
        hits.push({ rowKey: row.key, rowIndex, first: length });
        rowKeys.add(row.key);
        length += count;
      });
    }
    return { needle, length, rows: hits, rowKeys };
  };
}

/** The last row whose first hit is at or before the requested occurrence. */
export function transcriptMatchAt(index: TranscriptSearchIndex, position: number): TranscriptSearchMatch | null {
  if (position < 0 || position >= index.length) return null;
  let low = 0;
  let high = index.rows.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (index.rows[mid]!.first <= position) low = mid;
    else high = mid;
  }
  const { rowKey, rowIndex, first } = index.rows[low]!;
  return { rowKey, rowIndex, ordinal: position - first };
}

export interface SearchSegment {
  text: string;
  /** Not a hit; otherwise the hit's ordinal in the text. */
  hit: number | null;
}

/** `text` cut at the hits of `matcher`, for drawing plain text with highlighted runs. */
export function splitSearchHits(text: string, matcher: RegExp, firstOrdinal = 0): SearchSegment[] {
  const segments: SearchSegment[] = [];
  matcher.lastIndex = 0;
  let last = 0;
  let ordinal = firstOrdinal;
  for (let found = matcher.exec(text); found; found = matcher.exec(text)) {
    if (found.index > last) segments.push({ text: text.slice(last, found.index), hit: null });
    segments.push({ text: found[0], hit: ordinal });
    ordinal += 1;
    last = found.index + found[0].length;
  }
  matcher.lastIndex = 0;
  if (last < text.length) segments.push({ text: text.slice(last), hit: null });
  return segments;
}

/**
 * `document` with every hit in its text wrapped in a native `highlight`: the hit
 * keeps the style of the text around it (a heading's size, bold, a link). Code
 * cannot hold a highlight, so its hits are counted (keeping ordinals in step with
 * the row's text) but not drawn. `colorOf` picks each hit's color by ordinal.
 */
export function highlightDocument(
  document: TextViewDocument,
  matcher: RegExp,
  colorOf: (ordinal: number) => string,
): TextViewDocument {
  let ordinal = 0;
  const skipCode = (code: string) => {
    ordinal += countOccurrences(code, matcher);
  };
  const inlines = (content: TextViewInline[]): TextViewInline[] => {
    const out: TextViewInline[] = [];
    for (const node of content) {
      if (node.type === "text") {
        for (const segment of splitSearchHits(node.text, matcher, ordinal)) {
          if (segment.hit === null) {
            out.push({ type: "text", text: segment.text });
          } else {
            out.push({ type: "highlight", color: colorOf(segment.hit), content: [{ type: "text", text: segment.text }] });
            ordinal = segment.hit + 1;
          }
        }
      } else if (node.type === "code") {
        skipCode(node.code);
        out.push(node);
      } else if (
        node.type === "strong" || node.type === "emphasis" || node.type === "strikethrough" ||
        node.type === "underline" || node.type === "superscript" || node.type === "subscript" ||
        node.type === "small" || node.type === "highlight" || node.type === "textStyle" || node.type === "link"
      ) {
        out.push({ ...node, content: inlines(node.content) });
      } else {
        out.push(node);
      }
    }
    return out;
  };
  const cell = (value: { content: TextViewInline[]; colspan?: number }) => ({ ...value, content: inlines(value.content) });
  const blocks = (list: TextViewBlock[]): TextViewBlock[] =>
    list.map((block): TextViewBlock => {
      switch (block.type) {
        case "paragraph":
        case "heading":
          return { ...block, content: inlines(block.content) };
        case "blockquote":
          return { ...block, children: blocks(block.children) };
        case "list":
          return { ...block, items: block.items.map(item => ({ ...item, children: blocks(item.children) })) };
        case "details":
          return { ...block, summary: inlines(block.summary), children: blocks(block.children) };
        case "table":
          return { ...block, head: block.head.map(cell), rows: block.rows?.map(row => row.map(cell)) };
        case "codeBlock":
          skipCode(block.code);
          return block;
        default:
          return block;
      }
    });
  return {
    ...document,
    blocks: blocks(document.blocks),
    footnotes: document.footnotes?.map(note => ({ ...note, children: blocks(note.children) })),
  };
}

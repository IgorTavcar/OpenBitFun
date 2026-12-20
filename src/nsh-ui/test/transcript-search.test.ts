// Find in conversation counts and marks every occurrence of the query in the
// text a reader sees, and keeps hit ordinals in step between counting and drawing.

import { expect, test } from "nsh/test";
import type { TextViewDocument } from "nsh/base";
import {
  countOccurrences,
  createTranscriptSearch,
  formatSearchKey,
  highlightDocument,
  parseSearchKey,
  searchNeedle,
  searchRegExp,
  splitSearchHits,
  transcriptMatchAt,
} from "../src/transcriptSearch";

const textOf = (row: { key: string; text: string }) => row.text;

test("counts every occurrence, case-insensitively, CJK included", () => {
  const rows = [
    { key: "u1", text: "D:\\Work\n解压这个目录下的zip，他好像有macos 打包的一些问题" },
    { key: "tool", text: "" },
    { key: "a1", text: "找到问题了。我先把文件名转码验证一下，再决定怎么解压。" },
    { key: "a2", text: "Zip, zip and ZIP." },
  ];
  const matches = createTranscriptSearch(searchNeedle("  解压 "), textOf)(rows);
  expect(Array.from({ length: matches.length }, (_, i) => {
    const match = transcriptMatchAt(matches, i)!;
    return [match.rowKey, match.rowIndex, match.ordinal];
  })).toEqual([
    ["u1", 0, 0],
    ["a1", 2, 0],
  ]);
  expect(createTranscriptSearch("zip", textOf)(rows).length).toBe(4);
  const empty = createTranscriptSearch(searchNeedle("   "), textOf)(rows);
  expect(empty.length).toBe(0);
  expect(transcriptMatchAt(empty, 0)).toBe(null);
});

test("dense hits retain one offset per matching row and resolve boundary ordinals without rereading text", () => {
  const rows = [
    { key: "start", text: "文".repeat(100_000) },
    { key: "skip", text: "other" },
    { key: "middle", text: "文" },
    { key: "end", text: "文文" },
  ];
  let reads = 0;
  const matches = createTranscriptSearch("文", (row: typeof rows[number]) => {
    reads += 1;
    return row.text;
  })(rows);
  expect(matches.length).toBe(100_003);
  expect(matches.rows.length).toBe(3);
  expect([...matches.rowKeys]).toEqual(["start", "middle", "end"]);
  expect(transcriptMatchAt(matches, -1)).toBe(null);
  expect(transcriptMatchAt(matches, 99_999)).toEqual({ rowKey: "start", rowIndex: 0, ordinal: 99_999 });
  expect(transcriptMatchAt(matches, 100_000)).toEqual({ rowKey: "middle", rowIndex: 2, ordinal: 0 });
  expect(transcriptMatchAt(matches, 100_001)).toEqual({ rowKey: "end", rowIndex: 3, ordinal: 0 });
  expect(transcriptMatchAt(matches, 100_002)).toEqual({ rowKey: "end", rowIndex: 3, ordinal: 1 });
  expect(transcriptMatchAt(matches, 100_003)).toBe(null);
  expect(reads).toBe(rows.length);
});

test("prepending history and replacing the live tail only read changed rows and rebase the hit positions", () => {
  const settled = [{ key: "a", text: "no hits" }, { key: "b", text: "find" }];
  const read: string[] = [];
  const search = createTranscriptSearch("find", (row: typeof settled[number]) => {
    read.push(row.key);
    return row.text;
  });
  const before = search([...settled, { key: "tail", text: "" }]);
  expect(transcriptMatchAt(before, 0)).toEqual({ rowKey: "b", rowIndex: 1, ordinal: 0 });
  const rows = [{ key: "earlier", text: "Find" }, ...settled, { key: "tail", text: "find FIND" }];
  const after = search(rows);
  expect(read).toEqual(["a", "b", "tail", "earlier", "tail"]);
  expect(transcriptMatchAt(after, 1)).toEqual({ rowKey: "b", rowIndex: 2, ordinal: 0 });
  expect(transcriptMatchAt(after, 3)).toEqual({ rowKey: "tail", rowIndex: 3, ordinal: 1 });
  expect(createTranscriptSearch("hits", textOf)(rows).length).toBe(1);
});

test("the query is a literal, never a pattern", () => {
  expect(countOccurrences("a.b axb a.b", searchRegExp("a.b"))).toBe(2);
  expect(countOccurrences("f(x) + f(x", searchRegExp("f(x"))).toBe(2);
  expect(countOccurrences("C:\\Work and [ok]", searchRegExp("\\work"))).toBe(1);
  expect(countOccurrences("a-b a/b", searchRegExp("a-b"))).toBe(1);
});

test("splits text at hits with ordinals continuing from the given start", () => {
  expect(splitSearchHits("one Two two", searchRegExp("two"), 3)).toEqual([
    { text: "one ", hit: null },
    { text: "Two", hit: 3 },
    { text: " ", hit: null },
    { text: "two", hit: 4 },
  ]);
});

test("search keys round-trip and an empty needle highlights nothing", () => {
  expect(parseSearchKey(formatSearchKey({ needle: "a|b", active: 2 }))).toEqual({ needle: "a|b", active: 2 });
  expect(parseSearchKey("")).toBe(null);
  expect(parseSearchKey("-1|")).toBe(null);
});

test("highlights hits natively inside the document, skipping code but counting it", () => {
  const document: TextViewDocument = {
    blocks: [
      { type: "heading", level: 2, content: [{ type: "text", text: "Zip notes" }] },
      { type: "paragraph", content: [{ type: "code", code: "unzip" }, { type: "text", text: " then " }, { type: "strong", content: [{ type: "text", text: "zip" }] }] },
      { type: "codeBlock", code: "zip -r out.zip ." },
      { type: "list", items: [{ children: [{ type: "paragraph", content: [{ type: "text", text: "last zip" }] }] }] },
    ],
  };
  const colors: number[] = [];
  const out = highlightDocument(document, searchRegExp("zip"), ordinal => {
    colors.push(ordinal);
    return ordinal === 5 ? "active" : "other";
  });
  // Heading 0, inline code 1 (not drawn), bold 2, code block 3 and 4 (not drawn), list 5.
  expect(colors).toEqual([0, 2, 5]);
  expect(out.blocks[0]).toEqual({
    type: "heading",
    level: 2,
    content: [
      { type: "highlight", color: "other", content: [{ type: "text", text: "Zip" }] },
      { type: "text", text: " notes" },
    ],
  });
  expect(out.blocks[1]).toEqual({
    type: "paragraph",
    content: [
      { type: "code", code: "unzip" },
      { type: "text", text: " then " },
      { type: "strong", content: [{ type: "highlight", color: "other", content: [{ type: "text", text: "zip" }] }] },
    ],
  });
  expect(out.blocks[2]).toEqual(document.blocks[2]);
  expect(JSON.stringify(out.blocks[3])).toContain('"color":"active"');
});

import { expect, test } from "nsh/test";
import { measureVisualUnits, snapGraphemeEnd, visualUnitsOfCodeUnit } from "../src/transcript/answerUnits";
import { plainMarkdownExcerpt } from "../src/transcript/projection";

test("visualUnitsOfCodeUnit weights CJK/emoji higher than Latin and whitespace/syntax lower", () => {
  expect(visualUnitsOfCodeUnit("中".charCodeAt(0))).toBeGreaterThan(visualUnitsOfCodeUnit("a".charCodeAt(0)));
  expect(visualUnitsOfCodeUnit("a".charCodeAt(0))).toBeGreaterThan(visualUnitsOfCodeUnit(" ".charCodeAt(0)));
  expect(visualUnitsOfCodeUnit("*".charCodeAt(0))).toBe(0.5);
});

test("a mixed Markdown burst measures only new text and keeps joined glyphs intact", () => {
  const prefix = "国内新闻".repeat(7500);
  const suffix = "\n| [链接](https://example.com) | 👨‍👩‍👧‍👦 |";
  expect(measureVisualUnits(prefix + suffix, prefix.length)).toBe(measureVisualUnits(suffix));
  for (const glyph of ["👨‍👩‍👧‍👦", "👍🏽", "e\u0301", "🌍", "✈️"]) {
    const text = "Hi " + glyph + "!";
    expect(text.slice(0, snapGraphemeEnd(text, 4))).toBe("Hi " + glyph);
  }
});

test("plainMarkdownExcerpt strips raw Markdown syntax cleanly for TurnJumpRail previews", () => {
  const md = "### Response Overview\n\n1. **Finish persona tuning** — refine `SOUL.md` and [docs](https://example.com).\n- *Check* `agentEvents.ts`\n```ts\nconst x = 1;\n```";
  const excerpt = plainMarkdownExcerpt(md, 140);
  expect(excerpt).toBe("Response Overview 1. Finish persona tuning — refine SOUL.md and docs. Check agentEvents.ts const x = 1;");
  expect(excerpt).not.toContain("**");
  expect(excerpt).not.toContain("`");
  expect(excerpt).not.toContain("###");
  expect(excerpt).not.toContain("https://example.com");
});

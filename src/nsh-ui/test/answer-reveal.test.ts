import { expect, test } from "nsh/test";
import type { TextViewDocument } from "nsh/base";
import { answerTempo, fadeAnswerTail, lineRevealStyle } from "../src/transcript/answerReveal";

test("fast bursts stay in line mode through gaps, then return to glyphs on sparse input", () => {
  let pace = answerTempo(0, 0, 1.5, false);
  for (let i = 0; i < 12; i++) pace = answerTempo(pace.load, 90, 1.5, pace.fast);
  expect(pace.fast).toBe(false);
  for (let i = 0; i < 10; i++) pace = answerTempo(pace.load, 16, 8, pace.fast);
  expect(pace.fast).toBe(true);
  pace = answerTempo(pace.load, 300, 1.5, pace.fast);
  expect(pace.fast).toBe(true);
  pace = answerTempo(pace.load, 210, 1.5, pace.fast);
  expect(pace.fast).toBe(false);
});

test("the line mask grows one line at a time and only shades new rows even deep in a long reply", () => {
  const heights = [0, 0.3, 0.9, 1.1, 1.8, 2.3].map(phase => lineRevealStyle(120, 24, phase).maxHeight);
  expect(heights).toEqual([120, 144, 144, 168, 168, 192]);
  const deep = lineRevealStyle(0, 24, 1350.25);
  expect(deep.maxHeight).toBe(32424);
  expect(deep.maskImage).toContain("currentColor 32376px");
  expect(deep.maskImage!.length).toBeLessThan(400);
});

test("glyph opacity is linear on each display tick", () => {
  const document: TextViewDocument = { blocks: [
    { type: "paragraph", content: [{ type: "text", text: "新" }] },
  ] };
  for (const hz of [60, 90, 120, 144]) {
    for (let frame = 1; frame < hz * 0.128; frame++) {
      const now = frame * 1000 / hz;
      const block = fadeAnswerTail(document, "新", { now, ink: [{ start: 0, at: 0 }] }, "currentColor").blocks[0];
      if (block?.type !== "paragraph" || block.content[0]?.type !== "textStyle") throw new Error("Missing ink");
      expect(block.content[0].color).toContain(Math.round(100 * now / 128) + "%");
    }
  }
});

test("a slow tail fades only new text and keeps joined glyphs and link targets intact", () => {
  const link = { type: "link" as const, url: "https://example.com", content: [{ type: "text" as const, text: "来源" }] };
  const prefix = "[来源](https://example.com) 之前";
  const suffix = "新👩‍💻字";
  const document: TextViewDocument = { blocks: [
    { type: "paragraph", content: [link, { type: "text", text: " 之前" + suffix }] },
  ] };
  const tail = { now: 240, ink: [{ start: prefix.length, at: 140 }, { start: prefix.length + 2, at: 204 }] };
  const faded = fadeAnswerTail(document, prefix + suffix, tail, "currentColor");
  const block = faded.blocks[0]!;
  if (block.type !== "paragraph") throw new Error("Missing paragraph");
  expect(block.content[0]).toBe(link);
  expect(block.content[1]).toEqual({ type: "text", text: " 之前" });
  const [older, newer] = block.content.slice(2);
  if (older?.type !== "textStyle" || newer?.type !== "textStyle") throw new Error("Missing ink");
  expect(older.content).toEqual([{ type: "text", text: "新👩‍💻" }]);
  expect(newer.content).toEqual([{ type: "text", text: "字" }]);
  expect(older.color).not.toBe(newer.color);
  expect(fadeAnswerTail(document, prefix + suffix + "](", tail, "currentColor")).toBe(document);
});

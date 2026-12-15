import { batch, cleanup, effect, lifecycle, signal, untracked, type Bounds, type ViewStyle } from "nsh";
import type { TextViewDocument, TextViewInline } from "nsh/base";
import { LARGE_MARKDOWN_CHARS } from "../format";
import { measureVisualUnits, snapGraphemeEnd } from "./answerUnits";
import { textLineHeight, typeScale } from "../theme";
import { isHeadlessMotionSync, motionReduced } from "../ui/motion";

// The model can finish in less time than a reader takes to scan a paragraph.
// Only pace the mounted reply. Tool offsets, copy, persistence and the turn's
// completion all keep using the original stream.
const LINE_MS = 96;
const CATCH_UP_MS = 600;
const LINE_FADE = 1.65;
const GLYPH_MS = 128;
// Batch source changes to avoid parsing long Markdown on every display tick.
// Opacity and line masks still advance on every frame.
const MARKDOWN_BATCH_MS = 64;

/** About a dozen CJK characters arriving faster than a word at a time.
 * The gap between entry and exit keeps uneven network packets in one mode. */
export function answerTempo(load: number, elapsed: number, units: number, fast: boolean) {
  const next = Math.min(42, Math.max(0, load - elapsed * 0.1) + units);
  return { load: next, fast: next >= (fast ? 5 : 16) };
}

function fade(color: string, fraction: number): string {
  const opacity = Math.max(0, Math.min(1, fraction));
  return `color-mix(in srgb, ${color} ${Math.round(opacity * 100)}%, transparent)`;
}

/** Mask only the incoming lines. A fixed opaque prefix and at most two
 * partially visible lines keep the paint work independent of answer length.
 * Clip the layout as well so auto-follow never scrolls to invisible content. */
export function lineRevealStyle(origin: number, line: number, phase: number): ViewStyle {
  const first = Math.max(0, Math.floor(phase - LINE_FADE) + 1);
  const end = Math.ceil(phase);
  const stops = [`currentColor ${origin + first * line}px`];
  for (let row = first; row < end; row++) {
    const ink = fade("currentColor", (phase - row) / LINE_FADE);
    // A headline, table cell or paragraph gap can straddle the prose grid.
    // Feather both sides instead of cutting a glyph at the line boundary.
    stops.push(`${ink} ${origin + (row + 0.25) * line}px`, `${ink} ${origin + (row + 0.75) * line}px`);
  }
  const edge = origin + end * line;
  stops.push(`transparent ${edge}px`);
  return {
    maxHeight: Math.max(line, edge),
    overflow: "hidden",
    maskImage: `linear-gradient(to bottom, ${stops.join(", ")})`,
  };
}

type Ink = { start: number; at: number };
type Tail = { ink: readonly Ink[]; now: number };

/** Tint only the literal new suffix of prose. Leave links, code, syntax
 * rewrites and earlier spans intact, with no placeholder in the selection. */
export function fadeAnswerTail(document: TextViewDocument, source: string, tail: Tail, color: string): TextViewDocument {
  const block = document.blocks.at(-1);
  if (block?.type !== "paragraph" && block?.type !== "heading") return document;
  const last = block.content.at(-1);
  if (last?.type !== "text" || !source.endsWith(last.text)) return document;
  const literal = last.text;
  const offset = source.length - literal.length;
  const parts: TextViewInline[] = block.content.slice(0, -1);
  let cursor = 0;
  let at: number | undefined;
  function append(until: number) {
    if (until <= cursor) return;
    const run = { type: "text" as const, text: literal.slice(cursor, until) };
    parts.push(at === undefined ? run : {
      type: "textStyle", color: fade(color, (tail.now - at) / GLYPH_MS), content: [run],
    });
    cursor = until;
  }
  for (const ink of tail.ink) {
    const from = ink.start - offset;
    if (from > cursor) append(snapGraphemeEnd(literal, literal.charCodeAt(from - 1) === 0x200d ? from - 1 : from));
    at = ink.at;
  }
  append(literal.length);
  return { ...document, blocks: [...document.blocks.slice(0, -1), { ...block, content: parts }] };
}

export function createAnswerReveal(
  source: () => string,
  key: () => string,
  live: () => boolean,
  fresh: () => boolean,
  onTailResize?: (deltaHeight: number) => void,
) {
  const text = signal("");
  const pending = signal(false);
  const style = signal<ViewStyle | undefined>(undefined);
  const tail = signal<Tail | undefined>(undefined);
  let id: string | undefined;
  let wasLive = false;
  let target = "";
  let tempo = { load: 0, fast: false };
  let lastInput = 0;
  let lastPaint = -Infinity;
  let ink: Ink[] = [];
  let frame: number | undefined;
  let width = 0;
  let height = 0;
  let visibleHeight = 0;
  let lines: { origin: number; step: number; phase: number; time: number; period: number } | undefined;

  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }
  cleanup(stop);

  function reset() {
    stop();
    ink = [];
    lines = undefined;
    tempo = { load: 0, fast: false };
    pending.set(false);
    tail.set(undefined);
    style.set(undefined);
    text.set(target);
  }

  function paint(now: number) {
    frame = undefined;
    batch(() => advance(now));
  }

  function advance(now: number) {
    const previous = untracked(text);
    const hadMask = !!lines;
    const publish = target !== previous && (!(tempo.fast || lines) || now - lastPaint >= MARKDOWN_BATCH_MS);
    if (publish) {
      if (tempo.fast || lines) {
        lines ??= { origin: height, step: textLineHeight(typeScale.prose, 1.6), phase: 0, time: now, period: LINE_MS };
        ink = [];
      } else if (target.length <= LARGE_MARKDOWN_CHARS) {
        ink.push({ start: previous.length, at: now });
      }
      text.set(target);
      lastPaint = now;
    }

    if (lines) {
      const rows = Math.ceil((height - lines.origin) / lines.step);
      if (rows > 0) lines.phase += Math.max(0, now - lines.time) / lines.period;
      lines.time = now;
      const done = rows > 0 ? lines.phase >= rows - 1 + LINE_FADE : now - lastPaint >= LINE_MS;
      if (done && !publish) {
        lines = undefined;
        style.set(undefined);
      } else {
        style.set(lineRevealStyle(lines.origin, lines.step, lines.phase));
      }
    }
    if (ink.length || untracked(tail)) {
      ink = ink.filter(glyph => now - glyph.at < GLYPH_MS);
      tail.set(ink.length ? { ink: ink.slice(), now } : undefined);
    }
    // Removing the cap can reveal the final part of a burst in one layout.
    // Keep the observer live until that layout has actually been delivered.
    const more = hadMask || publish || !!lines || ink.length > 0 || target !== untracked(text);
    pending.set(more);
    if (more) frame = requestAnimationFrame(paint);
  }

  // The inner, non-shrinking Markdown view measures real wrapping at the
  // current font and pane width, even while its parent shows fewer lines.
  function onLayout(event: { bounds: Bounds }) {
    const size = event.bounds.size;
    if (lines && ((width > 0 && Math.abs(size.width - width) > 1) || size.height <= lines.origin)) {
      reset();
    } else if (lines && size.height !== height) {
      // Completing a table can rewrap and even shrink it. Keep the current
      // reveal position, retiming just the part still below the fold.
      const remaining = Math.ceil((size.height - lines.origin) / lines.step) - lines.phase + LINE_FADE - 1;
      if (remaining > 0) lines.period = Math.min(LINE_MS, CATCH_UP_MS / remaining);
    }
    width = size.width;
    height = size.height;
  }

  // A turn can settle before its final lines finish appearing. Follow the
  // outside edge through the last layout, never the hidden Markdown below it.
  function onVisibleLayout(event: { bounds: Bounds }) {
    const next = event.bounds.size.height;
    const delta = next - visibleHeight;
    visibleHeight = next;
    if (delta > 0.5) onTailResize?.(delta);
  }

  effect(() => {
    const current = key();
    const streaming = live();
    const next = source();
    const changed = id !== current;
    const entering = changed || (!wasLive && streaming);
    const finishing = !changed && (wasLive || frame !== undefined);
    const animate = (streaming || finishing) && !isHeadlessMotionSync() &&
      !motionReduced() && lifecycle() !== "background" && typeof requestAnimationFrame === "function";
    id = current;
    wasLive = streaming;
    if (changed) {
      target = "";
      reset();
      width = height = visibleHeight = 0;
    }
    const previous = entering ? "" : target;
    target = next;
    if (!animate || (entering && !fresh()) || !next.startsWith(previous)) {
      reset();
      return;
    }
    if (next === previous) return;
    const now = performance.now();
    tempo = answerTempo(tempo.load, now - lastInput, measureVisualUnits(next, previous.length), tempo.fast);
    lastInput = now;
    if (entering) {
      // Sample the first few packets together. A fast paragraph should not
      // begin by typing two characters and then exposing half a line.
      text.set("");
      lastPaint = now;
    }
    if (frame === undefined) frame = requestAnimationFrame(paint);
  });
  return { text, style, tail, pending, onLayout, onVisibleLayout };
}

export type AnswerReveal = ReturnType<typeof createAnswerReveal>;

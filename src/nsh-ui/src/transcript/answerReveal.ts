import { batch, cleanup, effect, lifecycle, signal, untracked, type Bounds, type ViewStyle } from "nsh";
import type { TextViewDocument, TextViewInline } from "nsh/base";
import { LARGE_MARKDOWN_CHARS } from "../format";
import { measureVisualUnits, snapGraphemeEnd } from "./answerUnits";
import { textLineHeight, typeScale } from "../theme";
import { isHeadlessMotionSync, motionReduced } from "../ui/motion";

// The model can finish in less time than a reader takes to scan a paragraph.
// Only pace the mounted reply. Tool offsets, copy, persistence and the turn's
// completion all keep using the original stream.
const GLYPH_MS = 128;
/** Feather height in prose-line multiples along the live reveal frontier. */
const FEATHER_LINES = 1.65;
/** Adaptive Markdown re-parse intervals while the smooth curtain absorbs bursts. */
const FIRST_BATCH_MS = 48;
const SHORT_BATCH_MS = 80;
const MEDIUM_BATCH_MS = 112;
const LONG_BATCH_MS = 150;
/** Smooth live reveal cruise bounds (points/sec): prioritizes 120Hz visual calm over instant dumps. */
const LIVE_MIN_SPEED = 115;
const LIVE_COMFORT_SPEED = 400;
const LIVE_SOFT_HEADROOM = 520;
const LIVE_CATCH_UP_SEC = 0.85;
/** Smooth velocity inertia (rad/s) so burst arrivals never cause acceleration jerks. */
const VEL_SMOOTHING = 9.0;
/** Gentle deceleration ramp time (s) when approaching the current tail. */
const BRAKE_TIME_SEC = 0.16;
/** Threshold (points) above which a settled giant burst accelerates to finish promptly. */
const GIANT_SETTLE_BACKLOG = 2400;
const GIANT_SETTLE_DURATION_MS = 720;
const SETTLE_MIN_SPEED = 155;
/** Keep the curtain alive briefly across mid-stream network pauses without snapping. */
const QUIET_FINISH_MS = 180;
const MAX_FRAME_DT_SEC = 0.05;

/** C1-smooth cruise speed with a soft hyperbolic knee above `LIVE_COMFORT_SPEED`. */
export function revealCruiseSpeed(remaining: number, minSpeed = LIVE_MIN_SPEED): number {
  const raw = Math.max(minSpeed, remaining / LIVE_CATCH_UP_SEC);
  if (raw <= LIVE_COMFORT_SPEED) return raw;
  const excess = raw - LIVE_COMFORT_SPEED;
  return LIVE_COMFORT_SPEED + (LIVE_SOFT_HEADROOM * excess) / (LIVE_SOFT_HEADROOM + excess);
}

/** About a dozen CJK characters arriving faster than a word at a time.
 * The gap between entry and exit keeps uneven network packets in one mode. */
export function answerTempo(load: number, elapsed: number, units: number, fast: boolean) {
  const next = Math.min(42, Math.max(0, load - elapsed * 0.1) + units);
  return { load: next, fast: next >= (fast ? 5 : 16) };
}

function markdownBatchMs(length: number, isFirst: boolean): number {
  if (isFirst) return FIRST_BATCH_MS;
  if (length < 2400) return SHORT_BATCH_MS;
  if (length < 6000) return MEDIUM_BATCH_MS;
  return LONG_BATCH_MS;
}

function fade(color: string, fraction: number): string {
  const opacity = Math.max(0, Math.min(1, fraction));
  return `color-mix(in srgb, ${color} ${Math.round(opacity * 100)}%, transparent)`;
}

/**
 * Continuous pixel-smooth reveal curtain for fast streamed replies.
 *
 * `leadY` advances smoothly on every display frame (60–144Hz) from `origin`
 * through `contentHeight + feather`:
 * - While `leadY < contentHeight`, `maxHeight` grows continuously pixel-by-pixel
 *   (no discrete line-height jumps) and the trailing `feather` band softens the
 *   emerging text with a smoothstep opacity ramp.
 * - Once `leadY` passes `contentHeight`, `maxHeight` rests at `contentHeight`
 *   while the opaque front (`leadY - feather`) finishes sweeping off the final
 *   line, so removing the mask when settled is visually seamless.
 */
export function revealCurtainStyle(
  origin: number,
  contentHeight: number,
  leadY: number,
  feather: number,
): ViewStyle {
  if (contentHeight <= 0) {
    const h = Math.max(1, Math.round(origin * 2) / 2);
    return {
      maxHeight: h,
      overflow: "hidden",
      maskImage: "linear-gradient(to bottom, transparent 0px, transparent 1px)",
    };
  }
  const visible = Math.min(contentHeight, Math.max(origin, leadY));
  const alignedHeight = Math.max(1, Math.round(visible * 2) / 2);
  const effectiveFeather = Math.max(1, feather);
  const opaque = Math.max(0, leadY - effectiveFeather);
  if (opaque >= contentHeight) {
    return {
      maxHeight: alignedHeight,
      overflow: "hidden",
    };
  }
  const span = Math.max(1, leadY - opaque);
  const p25 = opaque + span * 0.25;
  const p50 = opaque + span * 0.5;
  const p75 = opaque + span * 0.75;
  const stops = [
    `currentColor ${opaque.toFixed(1)}px`,
    `${fade("currentColor", 0.84)} ${p25.toFixed(1)}px`,
    `${fade("currentColor", 0.5)} ${p50.toFixed(1)}px`,
    `${fade("currentColor", 0.16)} ${p75.toFixed(1)}px`,
    `transparent ${leadY.toFixed(1)}px`,
  ];
  return {
    maxHeight: alignedHeight,
    overflow: "hidden",
    maskImage: `linear-gradient(to bottom, ${stops.join(", ")})`,
  };
}

/** Legacy helper kept for compatibility: maps fractional line `phase` onto continuous pixel reveal. */
export function lineRevealStyle(origin: number, line: number, phase: number): ViewStyle {
  const feather = line * FEATHER_LINES;
  const leadY = origin + Math.max(0, phase) * line;
  return revealCurtainStyle(origin, Math.max(leadY, origin + line), leadY, feather);
}

type Ink = { start: number; at: number };
type Tail = { ink: readonly Ink[]; now: number };

interface CurtainState {
  origin: number;
  leadY: number;
  velocity: number;
  feather: number;
  time: number;
  settleDeadline: number;
}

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
  let curtain: CurtainState | undefined;

  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }
  cleanup(stop);

  function reset() {
    stop();
    ink = [];
    curtain = undefined;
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
    const streaming = untracked(live);
    const hadMask = !!curtain;
    const batchMs = markdownBatchMs(target.length, previous.length === 0);
    const publish =
      target !== previous &&
      (!streaming || !(tempo.fast || curtain) || now - lastPaint >= batchMs);

    if (publish) {
      if (tempo.fast || curtain) {
        if (!curtain) {
          const lineH = textLineHeight(typeScale.prose, 1.6);
          curtain = {
            origin: height,
            leadY: height,
            velocity: 0,
            feather: lineH * FEATHER_LINES,
            time: now,
            settleDeadline: 0,
          };
        }
        ink = [];
      } else if (target.length <= LARGE_MARKDOWN_CHARS) {
        ink.push({ start: previous.length, at: now });
      }
      text.set(target);
      lastPaint = now;
    }

    if (curtain) {
      const dt = Math.min(MAX_FRAME_DT_SEC, Math.max(0, (now - curtain.time) / 1000));
      curtain.time = now;

      if (!streaming && curtain.settleDeadline === 0) {
        curtain.settleDeadline = now + GIANT_SETTLE_DURATION_MS;
      } else if (streaming) {
        curtain.settleDeadline = 0;
      }

      const hasMeasured = height > curtain.origin + 0.5;
      const goalY = hasMeasured ? height + curtain.feather : curtain.origin;
      const remaining = Math.max(0, goalY - curtain.leadY);

      if (hasMeasured && remaining > 0.25 && dt > 0) {
        let desiredVel = revealCruiseSpeed(remaining, streaming ? LIVE_MIN_SPEED : SETTLE_MIN_SPEED);
        if (!streaming && remaining > GIANT_SETTLE_BACKLOG) {
          // Only giant multi-screen dumps (e.g. instant paste / cached burst) accelerate
          // to guarantee bounded completion; normal replies keep their exact serene cruise speed.
          const timeLeftSec = Math.max(0.1, (curtain.settleDeadline - now) / 1000);
          const giantSpeed = remaining / timeLeftSec;
          const ramp = Math.min(1, (remaining - GIANT_SETTLE_BACKLOG) / GIANT_SETTLE_BACKLOG);
          desiredVel = Math.max(desiredVel, desiredVel + (giantSpeed - desiredVel) * ramp);
        }
        // Smooth braking into the final line so there is never an abrupt stop.
        const brakeFloor = (streaming ? LIVE_MIN_SPEED : SETTLE_MIN_SPEED) * BRAKE_TIME_SEC;
        if (remaining < brakeFloor) {
          desiredVel = Math.min(desiredVel, Math.max(24, remaining / BRAKE_TIME_SEC));
        }
        const blend = 1 - Math.exp(-dt * VEL_SMOOTHING);
        curtain.velocity += (desiredVel - curtain.velocity) * blend;
        const step = Math.min(remaining, Math.max(0, curtain.velocity * dt));
        curtain.leadY += step;
      } else if (remaining <= 0.25) {
        curtain.leadY = goalY;
        curtain.velocity = 0;
      }

      const fullyUncovered = hasMeasured
        ? curtain.leadY >= goalY - 0.5
        : now - lastPaint >= QUIET_FINISH_MS;

      if (fullyUncovered && !publish && target === untracked(text)) {
        curtain = undefined;
        style.set(undefined);
      } else {
        style.set(revealCurtainStyle(curtain.origin, height, curtain.leadY, curtain.feather));
      }
    }

    if (ink.length || untracked(tail)) {
      ink = ink.filter(glyph => now - glyph.at < GLYPH_MS);
      tail.set(ink.length ? { ink: ink.slice(), now } : undefined);
    }

    // Removing the cap can reveal the final part of a burst in one layout.
    // Keep the observer live until that layout has actually been delivered.
    const more = hadMask || publish || !!curtain || ink.length > 0 || target !== untracked(text);
    pending.set(more);
    if (more) frame = requestAnimationFrame(paint);
  }

  // The inner, non-shrinking Markdown view measures real wrapping at the
  // current font and pane width, even while its parent shows a smooth curtain.
  function onLayout(event: { bounds: Bounds }) {
    const size = event.bounds.size;
    if (curtain && ((width > 0 && Math.abs(size.width - width) > 1) || size.height <= curtain.origin)) {
      reset();
    } else if (curtain && size.height < curtain.leadY - curtain.feather) {
      // Completing a table can rewrap and shrink slightly; keep the reveal front in bounds.
      curtain.leadY = Math.max(curtain.origin, size.height);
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
    if (delta > 0.1) onTailResize?.(delta);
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
    if (next === previous) {
      // Streaming ended while curtain is still gliding: wake the frame loop so settle deadline starts.
      if (!streaming && curtain && frame === undefined) {
        frame = requestAnimationFrame(paint);
      }
      return;
    }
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

// Lightweight, zero-stall CJK-aware streaming text pacer for live AI replies.
//
// Design:
// 1. Visual-unit pacing tuned for 60Hz/120Hz displays: CJK/emoji weigh 1.5
//    units and `minUnitsPerSec` stays above 1 CJK glyph per 60Hz frame, so
//    Chinese streaming advances smoothly every frame with zero 30fps skip-frame
//    stutter.
// 2. Continuous velocity across brief SSE gaps: decays smoothly over idle time
//    instead of snapping to zero between packets, clamping frame dt so a single
//    slow display frame never dumps a giant clump.
// 3. Zero-stall O(1) reveal boundaries: pure charCode checks preserve UTF-16
//    surrogate pairs, ZWJ emoji clusters, combining marks, and already-buffered
//    atomic Markdown delimiters (`**`, `__`, `~~`, `\x`, fenced openers, closed
//    inline links) without ever freezing the stream waiting on future packets
//    or allocating `Intl.Segmenter` iterators per frame.

/** Approximate visual width of a single UTF-16 code unit in Latin-char units. */
export function visualUnitsOfCodeUnit(code: number): number {
  // Whitespace and Markdown delimiter syntax weigh less so formatting tokens
  // never slow visible character progression.
  if (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x2a /* * */ ||
    code === 0x5f /* _ */ ||
    code === 0x60 /* ` */ ||
    code === 0x7e /* ~ */
  ) {
    return 0.5;
  }
  // CJK Unified Ideographs, punctuation, Kana, Hangul, Fullwidth, and leading surrogates.
  if (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0xd800 && code <= 0xdbff)
  ) {
    return 1.5;
  }
  // Trailing surrogate contributes 0 so a surrogate pair totals 1.5 units.
  if (code >= 0xdc00 && code <= 0xdfff) {
    return 0;
  }
  return 1.0;
}

/** Computes total visual units of `text.slice(from, to)`. */
export function measureVisualUnits(text: string, from = 0, to = text.length): number {
  const start = Math.max(0, from);
  const end = Math.min(text.length, to);
  let total = 0;
  for (let i = start; i < end; i += 1) {
    total += visualUnitsOfCodeUnit(text.charCodeAt(i));
  }
  return total;
}

/** O(1) grapheme-cluster snap: never splits surrogate pairs, ZWJ emoji, skin tones, or combining marks. */
export function snapGraphemeEnd(target: string, requestedEnd: number): number {
  const len = target.length;
  let end = Math.min(len, Math.max(1, requestedEnd));
  if (end >= len) return len;

  const prev = target.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff && end < len) {
    end += 1;
  }

  while (end < len) {
    const next = target.charCodeAt(end);
    // Zero-width joiner (ZWJ emoji cluster).
    if (next === 0x200d) {
      end += 1;
      if (end < len) {
        const joined = target.charCodeAt(end);
        end += joined >= 0xd800 && joined <= 0xdbff && end + 1 < len ? 2 : 1;
      }
      continue;
    }
    // Variation selectors & combining diacritical marks.
    if (
      (next >= 0xfe00 && next <= 0xfe0f) ||
      (next >= 0x0300 && next <= 0x036f) ||
      (next >= 0x1ab0 && next <= 0x1aff) ||
      (next >= 0x20d0 && next <= 0x20ff)
    ) {
      end += 1;
      continue;
    }
    // Fitzpatrick skin-tone modifiers (U+1F3FB..U+1F3FF = 0xD83C + 0xDFFB..0xDFFF).
    if (next === 0xd83c && end + 1 < len) {
      const low = target.charCodeAt(end + 1);
      if (low >= 0xdffb && low <= 0xdfff) {
        end += 2;
        continue;
      }
    }
    break;
  }

  return Math.min(len, end);
}

const LINK_SNAP_LOOKAHEAD = 180;

/**
 * Computes a grapheme- and Markdown-safe reveal offset from `knownBoundary`
 * targeting `requestedEnd`, using only already-buffered text (never stalls).
 */
export function findSafeRevealEnd(
  target: string,
  requestedEnd: number,
  knownBoundary: number,
): number {
  const len = target.length;
  if (knownBoundary >= len) return len;
  const clamped = Math.max(knownBoundary + 1, Math.min(len, Math.floor(requestedEnd)));
  let end = snapGraphemeEnd(target, clamped);

  // If `end` lands inside an already-buffered Markdown link `[label](url)`, snap
  // cleanly past `)` so the URL renders as a link immediately without raw flash.
  // String.lastIndexOf on the full answer scans the entire prefix on a miss.
  // Both Markdown rules only apply near this boundary, including on long lines.
  const start = Math.max(0, end - LINK_SNAP_LOOKAHEAD);
  const window = target.slice(start, end + LINK_SNAP_LOOKAHEAD);
  const boundary = end - start;
  const lineStart = window.lastIndexOf("\n", boundary - 1) + 1;
  const openUrl = window.lastIndexOf("](", boundary - 1);
  if (openUrl >= lineStart) {
    const close = window.indexOf(")", openUrl + 2);
    const newline = window.indexOf("\n", openUrl + 2);
    if (close >= boundary && close < openUrl + LINK_SNAP_LOOKAHEAD && (newline < 0 || close < newline)) {
      end = start + close + 1;
    }
  }

  // A fence opener can only snap to a newline within 32 characters. If
  // the true start of the line is outside the window it cannot qualify.
  if (lineStart > 0 || start === 0) {
    let fence = lineStart;
    while (fence - lineStart < 3 && window.charCodeAt(fence) === 32) fence++;
    if (boundary > fence && window.startsWith("```", fence)) {
      const newline = window.indexOf("\n", fence + 3);
      if (newline >= end - start && newline - fence <= 32) end = start + newline + 1;
    }
  }

  if (end >= len) return len;

  // Keep already-buffered atomic inline delimiters intact (`**`, `__`, `~~`, `\x`, `` `` ``).
  const lastChar = target.charCodeAt(end - 1);
  if (lastChar === 96 /* ` */ && target.charCodeAt(end) === 96) {
    while (end < len && target.charCodeAt(end) === 96) {
      end += 1;
    }
  } else if (lastChar === 92 /* \ */) {
    end = snapGraphemeEnd(target, Math.min(len, end + 1));
  } else if (
    (lastChar === 42 /* * */ || lastChar === 95 /* _ */ || lastChar === 126 /* ~ */) &&
    target.charCodeAt(end) === lastChar
  ) {
    end = Math.min(len, end + 1);
  }

  return Math.max(knownBoundary + 1, Math.min(len, end));
}

/** Pacing profile for a single streaming channel (answer prose vs thinking notes). */
export interface StreamPacerProfile {
  /** Base visual rate (visual units/sec); kept above 1 CJK glyph per 60Hz frame. */
  minUnitsPerSec: number;
  /** Target backlog drain horizon in seconds. */
  drainHorizonSec: number;
  /** Soft cap during steady streaming (visual units/sec). */
  softMaxUnitsPerSec: number;
  /** Hard ceiling during very deep bursts (visual units/sec). */
  hardMaxUnitsPerSec: number;
  /** Backlog threshold (visual units) above which rate scales past `softMaxUnitsPerSec`. */
  heavyBacklogUnits: number;
  /** Exponential smoothing time constant (ms) when ramping velocity UP. */
  tauUpMs: number;
  /** Exponential smoothing time constant (ms) when ramping velocity DOWN. */
  tauDownMs: number;
  /** Idle velocity decay time constant (ms) across brief inter-packet pauses. */
  idleDecayTauMs: number;
  /** Maximum idle gap (ms) across which fractional carry is preserved. */
  carryRetentionMs: number;
  /** Per-frame visual-unit ceiling during normal backlog. */
  maxUnitsPerFrameNormal: number;
  /** Per-frame visual-unit ceiling during heavy backlog / finishing. */
  maxUnitsPerFrameHeavy: number;
}

export const ANSWER_PACER_PROFILE: Readonly<StreamPacerProfile> = Object.freeze({
  minUnitsPerSec: 128,
  drainHorizonSec: 0.16,
  softMaxUnitsPerSec: 680,
  hardMaxUnitsPerSec: 2800,
  heavyBacklogUnits: 280,
  tauUpMs: 60,
  tauDownMs: 170,
  idleDecayTauMs: 360,
  carryRetentionMs: 220,
  maxUnitsPerFrameNormal: 12,
  maxUnitsPerFrameHeavy: 64,
});

export const THINKING_PACER_PROFILE: Readonly<StreamPacerProfile> = Object.freeze({
  minUnitsPerSec: 160,
  drainHorizonSec: 0.14,
  softMaxUnitsPerSec: 960,
  hardMaxUnitsPerSec: 3600,
  heavyBacklogUnits: 360,
  tauUpMs: 55,
  tauDownMs: 150,
  idleDecayTauMs: 320,
  carryRetentionMs: 180,
  maxUnitsPerFrameNormal: 18,
  maxUnitsPerFrameHeavy: 96,
});

const MIN_STEP_DT_MS = 4;
const MAX_STEP_DT_MS = 28;

/** Mutable pacing state for one streaming channel (owned by `agentEvents`). */
export interface StreamPacerState {
  targetUnits: number;
  revealedUnits: number;
  velocity: number;
  carry: number;
  lastActiveMs: number | null;
  finishing: boolean;
}

export function createStreamPacerState(): StreamPacerState {
  return {
    targetUnits: 0,
    revealedUnits: 0,
    velocity: 0,
    carry: 0,
    lastActiveMs: null,
    finishing: false,
  };
}

export function resetStreamPacerState(state: StreamPacerState): void {
  state.targetUnits = 0;
  state.revealedUnits = 0;
  state.velocity = 0;
  state.carry = 0;
  state.lastActiveMs = null;
  state.finishing = false;
}

export function notePacerAppended(state: StreamPacerState, appendedChunk: string): void {
  state.targetUnits += measureVisualUnits(appendedChunk);
}

export function notePacerSyncedToTarget(state: StreamPacerState): void {
  state.revealedUnits = state.targetUnits;
  state.carry = 0;
  state.finishing = false;
}

export interface PacerStepOutcome {
  nextRevealed: number;
  advanced: boolean;
  hasRemaining: boolean;
}

/** Advances one display frame of smooth visual-unit reveal (pure on `target` + `state` + clock). */
export function stepStreamPacer(
  state: StreamPacerState,
  target: string,
  revealed: number,
  nowMs: number,
  dtMs: number,
  profile: StreamPacerProfile,
): PacerStepOutcome {
  const targetLen = target.length;
  if (revealed >= targetLen) {
    state.revealedUnits = state.targetUnits;
    if (state.lastActiveMs !== null && state.velocity > 0) {
      const idleMs = Math.max(0, nowMs - state.lastActiveMs);
      if (idleMs > profile.carryRetentionMs) state.carry = 0;
      if (idleMs > 1200) state.velocity = 0;
    }
    return { nextRevealed: targetLen, advanced: false, hasRemaining: false };
  }

  if (state.lastActiveMs !== null) {
    const gapMs = Math.max(0, nowMs - state.lastActiveMs);
    if (gapMs > 36) {
      state.velocity *= Math.exp(-gapMs / profile.idleDecayTauMs);
      if (gapMs > profile.carryRetentionMs) state.carry = 0;
    }
  }

  const clampedDt = Math.max(MIN_STEP_DT_MS, Math.min(MAX_STEP_DT_MS, dtMs));
  const backlogUnits = Math.max(0.5, state.targetUnits - state.revealedUnits);

  const horizonSec = state.finishing ? 0.09 : profile.drainHorizonSec;
  let desiredRate = Math.max(profile.minUnitsPerSec, backlogUnits / horizonSec);
  desiredRate = Math.min(
    backlogUnits <= profile.heavyBacklogUnits && !state.finishing
      ? profile.softMaxUnitsPerSec
      : profile.hardMaxUnitsPerSec,
    desiredRate,
  );

  if (state.velocity <= 0) {
    state.velocity = Math.min(desiredRate, Math.max(profile.minUnitsPerSec, desiredRate * 0.65));
  } else {
    const tau = state.finishing
      ? 40
      : desiredRate > state.velocity
        ? profile.tauUpMs
        : profile.tauDownMs;
    const alpha = 1 - Math.exp(-clampedDt / tau);
    state.velocity += (desiredRate - state.velocity) * alpha;
  }

  const maxFrameUnits =
    backlogUnits > profile.heavyBacklogUnits || state.finishing
      ? Math.min(profile.maxUnitsPerFrameHeavy, Math.max(profile.maxUnitsPerFrameNormal, backlogUnits / 4))
      : profile.maxUnitsPerFrameNormal;

  const addedUnits = (state.velocity * clampedDt) / 1000;
  state.carry = Math.min(backlogUnits + maxFrameUnits, state.carry + addedUnits);
  const budgetUnits = Math.min(backlogUnits, state.carry, maxFrameUnits);

  const firstUnitCost = Math.max(0.5, visualUnitsOfCodeUnit(target.charCodeAt(revealed)));
  if (budgetUnits < firstUnitCost) {
    state.lastActiveMs = nowMs;
    return { nextRevealed: revealed, advanced: false, hasRemaining: true };
  }

  let consumedUnits = 0;
  let rawEnd = revealed;
  while (rawEnd < targetLen) {
    const cost = visualUnitsOfCodeUnit(target.charCodeAt(rawEnd));
    if (rawEnd > revealed && consumedUnits + cost > budgetUnits) break;
    consumedUnits += cost;
    rawEnd += 1;
  }

  const nextEnd = findSafeRevealEnd(target, rawEnd, revealed);
  const actualUnits = measureVisualUnits(target, revealed, nextEnd);
  state.revealedUnits = Math.min(state.targetUnits, state.revealedUnits + actualUnits);
  state.carry = Math.max(0, state.carry - actualUnits);
  state.lastActiveMs = nowMs;

  return {
    nextRevealed: nextEnd,
    advanced: nextEnd > revealed,
    hasRemaining: nextEnd < targetLen,
  };
}

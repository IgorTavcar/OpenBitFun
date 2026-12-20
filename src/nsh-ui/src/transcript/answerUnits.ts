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

/** Grapheme-cluster snap: never splits surrogate pairs, ZWJ emoji, skin tones, or combining marks. */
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

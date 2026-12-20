// NSH 0.7.2's `Terminal` draws the 16 ANSI colors from one fixed palette (VS
// Code's), the same in both schemes: its blue (#2472c8) is dim on a dark canvas,
// its yellow and whites vanish on a light one. The widget has no palette prop, so
// the view rewrites the program's 16-color references into 24-bit colors of the
// scheme in use. The PTY stream and its history keep the original bytes; a scheme
// change replays them through a new projection.
//
// These values are terminal-domain colors (a program picks them by ANSI index), not
// app tokens: no semantic token says "ANSI bright magenta", and the canvas tokens
// they are tuned against are `palette().canvas` of each scheme.

type Rgb = readonly [number, number, number];
type Ansi16 = readonly [Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb, Rgb];

interface TerminalPalette {
  /** Foregrounds over the canvas: no explicit background is set. */
  readonly foreground: Ansi16;
  /** Foregrounds over a background the program set (`30;47`, `97;41`). */
  readonly foregroundOnColor: Ansi16;
  /** Backgrounds: saturated, as a program pairing them with black or white text expects. */
  readonly background: Ansi16;
}

function hex(value: number): Rgb {
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function ansi(values: readonly number[]): Ansi16 {
  return values.map(hex) as unknown as Ansi16;
}

// Order: black red green yellow blue magenta cyan white, then the bright eight.
const darkForeground = ansi([
  0x5c6370, 0xf47067, 0x57c785, 0xe0b04a, 0x5ea9ff, 0xc792ea, 0x4ec9d4, 0xc5ccd6,
  0x7f8794, 0xff938a, 0x7ee2a4, 0xf2cc6b, 0x8cc2ff, 0xdcb2ff, 0x7ee0e8, 0xf3f5f8,
]);

export const TERMINAL_PALETTES: Readonly<Record<"light" | "dark", TerminalPalette>> = {
  dark: {
    foreground: darkForeground,
    // Black stays black over a colored background (`30;42`, `30;43`).
    foregroundOnColor: ansi([
      0x1c1f24, 0xf47067, 0x57c785, 0xe0b04a, 0x5ea9ff, 0xc792ea, 0x4ec9d4, 0xc5ccd6,
      0x3e4451, 0xff938a, 0x7ee2a4, 0xf2cc6b, 0x8cc2ff, 0xdcb2ff, 0x7ee0e8, 0xf3f5f8,
    ]),
    background: ansi([
      0x2c313a, 0xb83a3a, 0x2f8a52, 0x9a7012, 0x2563c9, 0x8a4fc4, 0x16808c, 0xaab2bf,
      0x4b5263, 0xd9534f, 0x3aa865, 0xc2941d, 0x3b7ddd, 0xa66ad8, 0x1f9aa6, 0xe6e9ee,
    ]),
  },
  light: {
    // Dark enough for text on a white or paper canvas (>= 4.5:1), hue kept.
    foreground: ansi([
      0x24292f, 0xc4282f, 0x1a7f37, 0x8a5a00, 0x0b62c4, 0x8240c9, 0x0f7480, 0x57606a,
      0x6e7781, 0xa3151d, 0x116329, 0x6e4600, 0x0550ae, 0x6639ba, 0x0b5e66, 0x24292f,
    ]),
    // White stays light over a colored background (`97;41`, `37;44`).
    foregroundOnColor: ansi([
      0x24292f, 0xc4282f, 0x1a7f37, 0x8a5a00, 0x0b62c4, 0x8240c9, 0x0f7480, 0xeaeef2,
      0x57606a, 0xa3151d, 0x116329, 0x6e4600, 0x0550ae, 0x6639ba, 0x0b5e66, 0xffffff,
    ]),
    background: ansi([
      0x24292f, 0xcf222e, 0x1a7f37, 0xd4a72c, 0x0969da, 0x8250df, 0x1b7c83, 0xd0d7de,
      0x57606a, 0xfa4549, 0x2da44e, 0xeac54f, 0x218bff, 0xa475f9, 0x3192aa, 0xf6f8fa,
    ]),
  },
};

function sgrColor(prefix: 38 | 48, [r, g, b]: Rgb): string {
  return `${prefix};2;${r};${g};${b}`;
}

/**
 * Encodes clipboard text for terminal input, normalizing line endings to CR and
 * wrapping with bracketed-paste markers when the running program enabled DEC
 * private mode 2004.
 */
export function encodeTerminalPaste(text: string, bracketedPaste: boolean): string {
  const normalized = text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
  if (!normalized) return "";
  if (!bracketedPaste) return normalized;
  return `\x1b[200~${normalized.replace(/\x1b\[201~/g, "")}\x1b[201~`;
}

export interface TerminalColorOutputOptions {
  /** Called whenever DEC private mode 2004 (bracketed paste) toggles or resets. */
  onBracketedPasteChange?: (enabled: boolean) => void;
}

/**
 * One projection per renderer: rewrites the 16-color SGR references of `scheme`'s
 * palette, keeping incomplete control sequences across PTY chunks. 256-color
 * indices above 15 and 24-bit colors are the program's own and pass through.
 */
export function createTerminalColorOutput(
  scheme: "light" | "dark",
  options?: TerminalColorOutputOptions,
): (chunk: string) => string {
  const palette = TERMINAL_PALETTES[scheme];
  const csi = /\x1b\[([0-?]*)([ -/]*)([@-~])/y;
  const oscEnd = /\x07|\x18|\x1a|\x1b\\/g;
  const stringEnd = /\x18|\x1a|\x1b\\/g;
  let pending = "";
  let endOfString: RegExp | undefined;
  // The 16-color foreground in effect, re-emitted when a background comes or goes.
  let foreground: number | undefined;
  let backgroundSet = false;
  let bracketedPaste = false;

  const setBracketedPaste = (next: boolean) => {
    if (bracketedPaste === next) return;
    bracketedPaste = next;
    options?.onBracketedPasteChange?.(next);
  };

  const reset = () => {
    foreground = undefined;
    backgroundSet = false;
  };
  const foregroundFor = (index: number) =>
    sgrColor(38, (backgroundSet ? palette.foregroundOnColor : palette.foreground)[index]!);

  function projectSgr(sequence: string, parameters: string): string {
    if (parameters === "") {
      reset();
      return sequence;
    }
    const hadBackground = backgroundSet;
    const fields = parameters.split(";");
    const out: (string | { foreground: number })[] = [];
    let foregroundInSequence = false;
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!;
      const [code, ...colon] = field.split(":");
      const n = code === "" ? 0 : Number(code);
      if (n === 38 || n === 48 || n === 58) {
        const mode = Number(colon.length ? colon[0] : fields[i + 1]);
        const size = mode === 5 ? 2 : mode === 2 ? 4 : 0;
        if (!size) {
          // Malformed: leave the rest to the emulator untouched.
          out.push(...fields.slice(i));
          break;
        }
        const raw = colon.length ? [field] : fields.slice(i, i + 1 + size);
        if (!colon.length) i += size;
        const index = mode === 5 ? Number(colon.length ? colon[1] : raw[2]) : NaN;
        const basic = Number.isInteger(index) && index >= 0 && index < 16;
        if (n === 38) {
          foregroundInSequence = true;
          foreground = basic ? index : undefined;
          out.push(basic ? { foreground: index } : raw.join(";"));
        } else if (n === 48) {
          backgroundSet = true;
          out.push(basic ? sgrColor(48, palette.background[index]!) : raw.join(";"));
        } else {
          out.push(raw.join(";"));
        }
        continue;
      }
      if (n === 0) {
        reset();
        foregroundInSequence = false;
        out.push(field);
      } else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) {
        foreground = n >= 90 ? n - 82 : n - 30;
        foregroundInSequence = true;
        out.push({ foreground });
      } else if (n === 39) {
        foreground = undefined;
        foregroundInSequence = true;
        out.push(field);
      } else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) {
        backgroundSet = true;
        out.push(sgrColor(48, palette.background[n >= 100 ? n - 92 : n - 40]!));
      } else if (n === 49) {
        backgroundSet = false;
        out.push(field);
      } else {
        out.push(field);
      }
    }
    // The palette of a foreground follows the background in effect at the end of
    // the sequence (`31;41` sets the foreground first).
    const params = out.map(part => typeof part === "string" ? part : foregroundFor(part.foreground));
    if (!foregroundInSequence && hadBackground !== backgroundSet && foreground !== undefined) {
      params.push(foregroundFor(foreground));
    }
    return `\x1b[${params.join(";")}m`;
  }

  return chunk => {
    const data = pending + chunk;
    pending = "";
    let result = "";
    let offset = 0;
    while (offset < data.length) {
      if (endOfString) {
        endOfString.lastIndex = offset;
        const end = endOfString.exec(data);
        if (!end) {
          // Only retain an ESC that may be the start of an ST delimiter.
          if (data.endsWith("\x1b")) pending = "\x1b";
          return result + data.slice(offset, data.length - pending.length);
        }
        result += data.slice(offset, endOfString.lastIndex);
        offset = endOfString.lastIndex;
        endOfString = undefined;
        continue;
      }
      const escape = data.indexOf("\x1b", offset);
      if (escape < 0) return result + data.slice(offset);
      result += data.slice(offset, escape);
      csi.lastIndex = escape;
      const match = csi.exec(data);
      if (match) {
        const [sequence, parameters, intermediates, final] = match;
        if (!intermediates && (final === "h" || final === "l") && parameters?.startsWith("?")) {
          if (parameters.slice(1).split(";").some(part => Number(part) === 2004)) {
            setBracketedPaste(final === "h");
          }
        } else if (intermediates === "!" && final === "p" && !parameters) {
          setBracketedPaste(false);
        }
        result += final === "m" && !intermediates && /^[0-9;:]*$/.test(parameters!)
          ? projectSgr(sequence, parameters!) : sequence;
        offset = csi.lastIndex;
        continue;
      }
      const suffix = data.slice(escape);
      if (suffix.length <= 128 && /^\x1b(?:\[[0-?]*[ -/]*)?$/.test(suffix)) {
        pending = suffix;
        break;
      }
      const next = data[escape + 1];
      if (next === "]") endOfString = oscEnd;
      else if (next && "PX^_".includes(next)) endOfString = stringEnd;
      else if (next === "c") {
        reset();
        setBracketedPaste(false);
      }
      offset = escape + (next && next !== "\x1b" ? 2 : 1);
      result += data.slice(escape, offset);
    }
    return result;
  };
}

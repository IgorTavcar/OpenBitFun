// Shared nice-number axis scaling and formatting for native Canvas charts (`GenChart` & `NativeChart`).

export interface NiceScale {
  min: number;
  max: number;
  ticks: number[];
}

/**
 * Computes human-friendly 1-2-2.5-5 axis ticks so integer data like 0..1617
 * produces clean ticks (0, 500, 1000, 1500, 2000) instead of 404.25 / 808.5 / 1212.75.
 */
export function niceAxisScale(dataMin: number, dataMax: number, desiredIntervals = 4): NiceScale {
  const safeMin = Number.isFinite(dataMin) ? Math.min(0, dataMin) : 0;
  const safeMax = Number.isFinite(dataMax) ? Math.max(0, dataMax) : 1;
  const span = safeMax - safeMin;
  if (span <= 0) {
    return { min: 0, max: 4, ticks: [0, 1, 2, 3, 4] };
  }
  const rawStep = span / Math.max(2, desiredIntervals);
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const residual = rawStep / magnitude;
  const niceFactor = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10;
  const step = niceFactor * magnitude;
  const min = Math.floor(safeMin / step) * step;
  const max = Math.ceil(safeMax / step) * step;
  const ticks: number[] = [];
  const count = Math.min(8, Math.max(2, Math.round((max - min) / step)));
  for (let i = 0; i <= count; i += 1) {
    const val = min + i * step;
    ticks.push(Math.abs(val) < step * 1e-6 ? 0 : Math.round(val * 1e6) / 1e6);
  }
  return { min, max: ticks[ticks.length - 1] ?? max, ticks };
}

/** Compact, clean axis tick formatting without locale-dependent surprises. */
export function formatAxisTick(value: number, format?: unknown, currency?: unknown): string {
  if (!Number.isFinite(value)) return "0";
  const prefix = format === "currency" ? (currency === "EUR" ? "€" : currency === "GBP" ? "£" : "$") : "";
  const suffix = format === "percent" ? "%" : "";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs >= 1_000_000) {
    const scaled = Math.round((abs / 1_000_000) * 10) / 10;
    return `${sign}${prefix}${scaled}M${suffix}`;
  }
  if (abs >= 10_000) {
    const scaled = Math.round((abs / 1_000) * 10) / 10;
    return `${sign}${prefix}${scaled}k${suffix}`;
  }
  if (Number.isInteger(abs)) {
    return `${sign}${prefix}${abs.toLocaleString("en-US")}${suffix}`;
  }
  const rounded = Math.round(abs * 100) / 100;
  return `${sign}${prefix}${rounded}${suffix}`;
}

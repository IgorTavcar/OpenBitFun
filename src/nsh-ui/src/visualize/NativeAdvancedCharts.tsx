// Native NSH renderers for all advanced declarative charts from pre-PR-#4066:
// sparkline, ranking/leaderboard/rankedList, horizontalBar, stackedBar(100),
// horizontalStackedBar(100), stackedArea, funnel, waterfall, histogram, heatmap,
// box-plot/boxPlot, sankey, plus shared filterColumn & Cartesian overlays.

import { Canvas, computed, Path2D, Scroll, signal, Text, View } from "nsh";
import type { Signal } from "nsh";
import { canvasFont, fontMono, palette, radii, space, textLineHeight, textSize, typeScale, uiFontWeight } from "../theme";
import { Button } from "../ui/primitives";
import { formatAxisTick, niceAxisScale } from "./chartScale";

type RecordRow = Record<string, unknown>;
type FollowUp = (prompt: string) => void;

const advancedStates = new Map<string, Record<string, Signal<string>>>();

function advState(key: string, field: string, initial: string): Signal<string> {
  let bucket = advancedStates.get(key);
  if (!bucket) {
    bucket = {};
    advancedStates.set(key, bucket);
  }
  if (!bucket[field]) bucket[field] = signal(initial);
  return bucket[field];
}

export function resetNativeAdvancedChartState(): void {
  advancedStates.clear();
}

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return String(value);
  return "";
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function maybeNum(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function record(value: unknown): value is RecordRow {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function chartConfigOf(spec: RecordRow): RecordRow {
  return record(spec.spec) ? spec.spec : spec;
}

export function resolveAdvancedKind(spec: RecordRow): string {
  const cfg = chartConfigOf(spec);
  const raw = text(cfg.type || spec.kind);
  if (raw === "bar" && cfg.stacked === "percent") return "stackedBar100";
  if (raw === "bar" && cfg.stacked) return "stackedBar";
  if (raw === "area" && cfg.stacked) return "stackedArea";
  return raw;
}

export const ADVANCED_CHART_KINDS: ReadonlySet<string> = new Set([
  "sparkline",
  "ranking",
  "leaderboard",
  "rankedList",
  "horizontalBar",
  "horizontalStackedBar",
  "horizontalStackedBar100",
  "stackedBar",
  "stackedBar100",
  "stackedArea",
  "funnel",
  "waterfall",
  "histogram",
  "heatmap",
  "box-plot",
  "boxPlot",
  "sankey",
]);

function normalizeRows(spec: RecordRow): { rows: RecordRow[]; columns: string[] } {
  const rawRows = Array.isArray(spec.rows) ? spec.rows : [];
  const columns = Array.isArray(spec.columns) ? spec.columns.map(text) : [];
  if (rawRows.length === 0) return { rows: [], columns };
  if (Array.isArray(rawRows[0])) {
    const cols = columns.length ? columns : (rawRows[0] as unknown[]).map((_, i) => `c${i}`);
    const rows = rawRows
      .filter((r): r is unknown[] => Array.isArray(r))
      .map(r => Object.fromEntries(cols.map((col, i) => [col || `c${i}`, r[i]])));
    return { rows, columns: cols };
  }
  const rows = rawRows.filter(record);
  const cols = columns.length ? columns : Object.keys(rows[0] ?? {});
  return { rows, columns: cols };
}

/** Pivots long-format rows `{ x, series, y }` into wide `{ [xKey], [s1], [s2], ... }`. */
function pivotLongSeries(
  rows: RecordRow[],
  xKey: string,
  seriesKey: string,
  yKey: string,
): { rows: RecordRow[]; series: string[] } {
  const seriesOrder: string[] = [];
  const seenSeries = new Set<string>();
  const byX = new Map<string, RecordRow>();
  for (const row of rows) {
    const xv = text(row[xKey]);
    const sv = text(row[seriesKey]);
    if (!sv) continue;
    if (!seenSeries.has(sv)) {
      seenSeries.add(sv);
      seriesOrder.push(sv);
    }
    let bucket = byX.get(xv);
    if (!bucket) {
      bucket = { [xKey]: row[xKey] };
      byX.set(xv, bucket);
    }
    bucket[sv] = num(row[yKey]);
  }
  return { rows: [...byX.values()], series: seriesOrder };
}

function Header(props: { title: string; description?: string }) {
  if (!props.title && !props.description) return null;
  return (
    <View style={{ gap: 4 }}>
      {props.title ? (
        <Text
          style={{
            color: palette().text,
            fontSize: textSize(typeScale.sectionTitle),
            lineHeight: textLineHeight(typeScale.sectionTitle, 1.35),
            fontWeight: uiFontWeight("600"),
          }}
        >
          {props.title}
        </Text>
      ) : null}
      {props.description ? (
        <Text style={{ color: palette().textMuted, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.5) }}>
          {props.description}
        </Text>
      ) : null}
    </View>
  );
}

function Legend(props: { items: string[] }) {
  if (props.items.length === 0) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
      {props.items.map((label, index) => (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: radii.pill,
              backgroundColor: palette().gitLanes[index % palette().gitLanes.length],
            }}
          />
          <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3) }}>
            {label}
          </Text>
        </View>
      ))}
    </View>
  );
}

// --- Filter wrapper -----------------------------------------------------------

export function FilterStrip(props: {
  options: string[];
  active: () => string;
  onSelect: (next: string) => void;
}) {
  if (props.options.length <= 1) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
      {props.options.map(option => (
        <Button
          label={option}
          size="xs"
          variant={props.active() === option ? "primary" : "ghost"}
          onPress={() => props.onSelect(option)}
        />
      ))}
    </View>
  );
}

// --- Sparkline ----------------------------------------------------------------

function NativeSparkline(props: { rows: RecordRow[]; xKey: string; yKey: string }) {
  const values = props.rows.map(r => num(r[props.yKey]));
  const latest = values[values.length - 1];
  const first = values[0];
  const delta = values.length > 1 ? latest - first : 0;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, width: "100%", minWidth: 0 }}>
      <Canvas
        style={{ flex: 1, minWidth: 120, height: 56 }}
        draw={(cx, size) => {
          const p = palette();
          const padX = 6;
          const padY = 8;
          const w = Math.max(1, size.width - padX * 2);
          const h = Math.max(1, size.height - padY * 2);
          const min = Math.min(...values);
          const max = Math.max(...values);
          const span = max - min || 1;
          const pts = values.map((v, i) => [
            padX + (i / Math.max(1, values.length - 1)) * w,
            padY + h - ((v - min) / span) * h,
          ] as const);

          cx.clearRect(0, 0, size.width, size.height);
          if (pts.length > 1) {
            cx.beginPath();
            pts.forEach(([px, py], i) => (i === 0 ? cx.moveTo(px, py) : cx.lineTo(px, py)));
            cx.lineTo(pts[pts.length - 1][0], padY + h);
            cx.lineTo(pts[0][0], padY + h);
            cx.closePath();
            cx.globalAlpha = 0.14;
            cx.fillStyle = p.accent;
            cx.fill();
            cx.globalAlpha = 1;

            cx.strokeStyle = p.accent;
            cx.lineWidth = 2;
            cx.beginPath();
            pts.forEach(([px, py], i) => (i === 0 ? cx.moveTo(px, py) : cx.lineTo(px, py)));
            cx.stroke();
          }
          const last = pts[pts.length - 1];
          if (last) {
            cx.fillStyle = p.accent;
            cx.beginPath();
            cx.arc(last[0], last[1], 3.5, 0, Math.PI * 2);
            cx.fill();
          }
        }}
      />
      <View style={{ alignItems: "flex-end", gap: 2 }}>
        <Text style={{ color: palette().text, fontSize: textSize(16), fontWeight: "700", fontFamily: fontMono() }}>
          {formatAxisTick(latest)}
        </Text>
        {values.length > 1 ? (
          <Text
            style={{
              color: delta >= 0 ? palette().success : palette().danger,
              fontSize: textSize(11),
              fontFamily: fontMono(),
            }}
          >
            {`${delta >= 0 ? "+" : ""}${formatAxisTick(delta)}`}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

// --- Ranking / Leaderboard / RankedList ---------------------------------------

function NativeRanking(props: {
  stateKey: string;
  rows: RecordRow[];
  labelKey: string;
  valueKey: string;
  sortOrder?: string;
  onSelectRow?: (row: RecordRow) => void;
}) {
  const sorted = [...props.rows];
  if (props.sortOrder === "ascending") {
    sorted.sort((a, b) => num(a[props.valueKey]) - num(b[props.valueKey]));
  } else if (props.sortOrder !== "original") {
    sorted.sort((a, b) => num(b[props.valueKey]) - num(a[props.valueKey]));
  }
  const expanded = advState(props.stateKey, "expanded", "0");
  const selected = advState(props.stateKey, "selected", "-1");
  const maxVal = Math.max(1e-9, ...sorted.map(r => Math.abs(num(r[props.valueKey]))));
  const limit = 8;
  const visible = computed(() => (expanded() === "1" ? sorted : sorted.slice(0, limit)));

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
      {visible().map((row, idx) => {
        const val = num(row[props.valueKey]);
        const frac = Math.max(0.02, Math.min(1, Math.abs(val) / maxVal));
        const isSel = () => selected() === String(idx);
        return (
          <View
            style={{
              gap: 4,
              paddingHorizontal: space.sm,
              paddingVertical: space.xs + 2,
              borderRadius: radii.sm,
              backgroundColor: isSel() ? palette().accentSoft : "transparent",
            }}
            onPress={() => {
              selected.set(String(idx));
              props.onSelectRow?.(row);
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
              <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Text style={{ width: 22, color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>
                  {String(idx + 1).padStart(2, "0")}
                </Text>
                <Text style={{ flex: 1, minWidth: 0, color: palette().text, fontSize: textSize(13), fontWeight: uiFontWeight(idx === 0 ? "600" : "400") }}>
                  {text(row[props.labelKey])}
                </Text>
              </View>
              <Text style={{ color: palette().textSecondary, fontSize: textSize(12), fontWeight: "600", fontFamily: fontMono() }}>
                {formatAxisTick(val)}
              </Text>
            </View>
            <View style={{ marginLeft: 30, height: 6, borderRadius: radii.pill, backgroundColor: palette().surfaceSubtle, overflow: "hidden" }}>
              <View
                style={{
                  width: `${Math.round(frac * 100)}%`,
                  height: 6,
                  borderRadius: radii.pill,
                  backgroundColor: palette().gitLanes[idx === 0 ? 0 : 1 % palette().gitLanes.length],
                }}
              />
            </View>
          </View>
        );
      })}
      {sorted.length > limit ? (
        <View style={{ alignSelf: "flex-start" }}>
          <Button
            label={expanded() === "1" ? "Show fewer" : `Show all (${sorted.length})`}
            size="xs"
            variant="ghost"
            onPress={() => expanded.set(expanded() === "1" ? "0" : "1")}
          />
        </View>
      ) : null}
    </View>
  );
}

// --- Stacked & Horizontal Bars / Stacked Area ---------------------------------

function NativeCartesianAdvanced(props: {
  kind: string;
  rows: RecordRow[];
  xKey: string;
  series: string[];
  height?: number;
}) {
  const isHorizontal = props.kind.startsWith("horizontal");
  const isPercent = props.kind.endsWith("100");
  const isStacked = props.kind.includes("Stacked") || props.kind.includes("stacked");
  const isArea = props.kind === "stackedArea";
  const chartHeight = props.height ?? (isHorizontal ? Math.max(180, Math.min(440, props.rows.length * 36 + 44)) : 230);

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
      <Canvas
        style={{ width: "100%", height: chartHeight }}
        draw={(cx, size) => {
          const p = palette();
          const colors = p.gitLanes;
          const rows = props.rows;
          const keys = props.series;
          cx.clearRect(0, 0, size.width, size.height);
          if (!rows.length || !keys.length) return;

          if (isHorizontal) {
            cx.font = canvasFont(11);
            const maxLbl = rows.reduce((m, row) => {
              const s = text(row[props.xKey]).slice(0, 16);
              const wMeasure = typeof cx.measureText === "function" ? cx.measureText(s).width : s.length * 6.5;
              return Math.max(m, wMeasure);
            }, 36);
            const left = Math.max(56, Math.min(Math.round(size.width * 0.36), Math.ceil(maxLbl) + 16));
            const right = 20;
            const top = 12;
            const bottom = 26;
            const w = Math.max(1, size.width - left - right);
            const h = Math.max(1, size.height - top - bottom);

            let maxVal = 0;
            if (isPercent) {
              maxVal = 100;
            } else if (isStacked) {
              maxVal = Math.max(1, ...rows.map(r => keys.reduce((s, k) => s + Math.max(0, num(r[k])), 0)));
            } else {
              maxVal = Math.max(1, ...rows.flatMap(r => keys.map(k => Math.max(0, num(r[k])))));
            }
            const scale = isPercent ? { min: 0, max: 100, ticks: [0, 25, 50, 75, 100] } : niceAxisScale(0, maxVal, 4);
            const xOf = (v: number) => left + ((v - scale.min) / (scale.max - scale.min || 1)) * w;

            cx.font = canvasFont(11);
            for (const tick of scale.ticks) {
              const px = xOf(tick);
              cx.strokeStyle = p.borderSubtle;
              cx.lineWidth = 1;
              cx.beginPath();
              cx.moveTo(px, top);
              cx.lineTo(px, top + h);
              cx.stroke();
              cx.fillStyle = p.textMuted;
              cx.textAlign = "center";
              cx.fillText(isPercent ? `${tick}%` : formatAxisTick(tick), Math.round(px), Math.round(size.height - 8));
            }

            const slot = h / rows.length;
            rows.forEach((row, rIdx) => {
              const cy = top + rIdx * slot + slot / 2;
              cx.fillStyle = p.textSecondary;
              cx.textAlign = "right";
              cx.fillText(text(row[props.xKey]).slice(0, 14), Math.round(left - 10), Math.round(cy + 4));

              if (isStacked) {
                const barH = Math.max(8, Math.min(22, slot * 0.6));
                const total = Math.max(1e-9, keys.reduce((s, k) => s + Math.max(0, num(row[k])), 0));
                let cursor = 0;
                keys.forEach((key, sIdx) => {
                  const raw = Math.max(0, num(row[key]));
                  const v = isPercent ? (raw / total) * 100 : raw;
                  const bx = xOf(cursor);
                  const bw = Math.max(0, xOf(cursor + v) - bx);
                  if (bw > 0.5) {
                    cx.fillStyle = colors[sIdx % colors.length];
                    cx.fillRect(bx, cy - barH / 2, bw, barH);
                  }
                  cursor += v;
                });
              } else {
                const groupH = Math.max(8, Math.min(26, slot * 0.68));
                const barH = Math.max(3, groupH / keys.length - 1.5);
                keys.forEach((key, sIdx) => {
                  const v = Math.max(0, num(row[key]));
                  const by = cy - groupH / 2 + sIdx * (groupH / keys.length);
                  const bw = Math.max(1, xOf(v) - xOf(0));
                  cx.fillStyle = colors[sIdx % colors.length];
                  const bar = new Path2D();
                  bar.roundRect(xOf(0), by, bw, barH, Math.min(3, barH / 2));
                  cx.fill(bar);
                });
              }
            });
            cx.textAlign = "left";
            return;
          }

          // Vertical stackedBar / stackedBar100 / stackedArea
          const left = 48;
          const right = 16;
          const top = 16;
          const bottom = 26;
          const w = Math.max(1, size.width - left - right);
          const h = Math.max(1, size.height - top - bottom);

          const maxSum = isPercent
            ? 100
            : Math.max(1, ...rows.map(r => keys.reduce((s, k) => s + Math.max(0, num(r[k])), 0)));
          const scale = isPercent ? { min: 0, max: 100, ticks: [0, 25, 50, 75, 100] } : niceAxisScale(0, maxSum, 4);
          const yOf = (v: number) => top + h - ((v - scale.min) / (scale.max - scale.min || 1)) * h;

          cx.font = canvasFont(11);
          for (const tick of scale.ticks) {
            const py = yOf(tick);
            cx.strokeStyle = p.borderSubtle;
            cx.lineWidth = 1;
            cx.beginPath();
            cx.moveTo(left, py);
            cx.lineTo(left + w, py);
            cx.stroke();
            cx.fillStyle = p.textMuted;
            cx.textAlign = "right";
            cx.fillText(isPercent ? `${tick}%` : formatAxisTick(tick), Math.round(left - 8), Math.round(py + 4));
          }

          const slot = w / Math.max(1, rows.length);
          if (isArea) {
            const cumulative: number[][] = rows.map(() => new Array(keys.length + 1).fill(0));
            rows.forEach((row, i) => {
              const total = Math.max(1e-9, keys.reduce((s, k) => s + Math.max(0, num(row[k])), 0));
              let acc = 0;
              keys.forEach((k, sIdx) => {
                const raw = Math.max(0, num(row[k]));
                acc += isPercent ? (raw / total) * 100 : raw;
                cumulative[i][sIdx + 1] = acc;
              });
            });
            keys.forEach((_, sIdx) => {
              const color = colors[sIdx % colors.length];
              cx.beginPath();
              rows.forEach((_, i) => {
                const px = left + i * slot + slot / 2;
                const py = yOf(cumulative[i][sIdx + 1]);
                if (i === 0) cx.moveTo(px, py);
                else cx.lineTo(px, py);
              });
              for (let i = rows.length - 1; i >= 0; i--) {
                const px = left + i * slot + slot / 2;
                const py = yOf(cumulative[i][sIdx]);
                cx.lineTo(px, py);
              }
              cx.closePath();
              cx.globalAlpha = 0.28;
              cx.fillStyle = color;
              cx.fill();
              cx.globalAlpha = 1;

              cx.strokeStyle = color;
              cx.lineWidth = 1.8;
              cx.beginPath();
              rows.forEach((_, i) => {
                const px = left + i * slot + slot / 2;
                const py = yOf(cumulative[i][sIdx + 1]);
                if (i === 0) cx.moveTo(px, py);
                else cx.lineTo(px, py);
              });
              cx.stroke();
            });
          } else {
            const barW = Math.max(6, Math.min(44, slot * 0.6));
            rows.forEach((row, rIdx) => {
              const bx = left + rIdx * slot + (slot - barW) / 2;
              const total = Math.max(1e-9, keys.reduce((s, k) => s + Math.max(0, num(row[k])), 0));
              let cursor = 0;
              keys.forEach((k, sIdx) => {
                const raw = Math.max(0, num(row[k]));
                const v = isPercent ? (raw / total) * 100 : raw;
                const yTop = yOf(cursor + v);
                const yBot = yOf(cursor);
                if (yBot - yTop > 0.5) {
                  cx.fillStyle = colors[sIdx % colors.length];
                  cx.fillRect(bx, yTop, barW, yBot - yTop);
                }
                cursor += v;
              });
            });
          }

          cx.fillStyle = p.textMuted;
          cx.textAlign = "center";
          const step = Math.max(1, Math.ceil(rows.length / Math.max(1, Math.floor(w / 56))));
          rows.forEach((row, i) => {
            if (i % step === 0 || i === rows.length - 1) {
              cx.fillText(text(row[props.xKey]).slice(0, 10), Math.round(left + i * slot + slot / 2), Math.round(size.height - 8));
            }
          });
          cx.textAlign = "left";
        }}
      />
      <Legend items={props.series} />
    </View>
  );
}

// --- Funnel -------------------------------------------------------------------

function NativeFunnel(props: { rows: RecordRow[]; labelKey: string; valueKey: string }) {
  const first = Math.max(1e-9, num(props.rows[0]?.[props.valueKey]));
  const maxVal = Math.max(1e-9, ...props.rows.map(r => Math.max(0, num(r[props.valueKey]))));
  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
      {props.rows.map((row, idx) => {
        const val = Math.max(0, num(row[props.valueKey]));
        const pctFirst = Math.round((val / first) * 100);
        const prev = idx > 0 ? Math.max(1e-9, num(props.rows[idx - 1]?.[props.valueKey])) : val;
        const pctStep = idx > 0 ? Math.round((val / prev) * 100) : 100;
        const widthPct = Math.max(14, Math.round((val / maxVal) * 100));
        return (
          <View style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={{ color: palette().text, fontSize: textSize(12), fontWeight: uiFontWeight("500") }}>
                {text(row[props.labelKey])}
              </Text>
              <Text style={{ color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>
                {`${formatAxisTick(val)} · ${pctFirst}%${idx > 0 ? ` (${pctStep}% of prev)` : ""}`}
              </Text>
            </View>
            <View style={{ width: "100%", alignItems: "center" }}>
              <View
                style={{
                  width: `${widthPct}%`,
                  height: 22,
                  borderRadius: radii.sm,
                  backgroundColor: palette().gitLanes[idx % palette().gitLanes.length],
                  opacity: 0.86,
                }}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}

// --- Waterfall ----------------------------------------------------------------

function NativeWaterfall(props: { rows: RecordRow[]; labelKey: string; valueKey: string; beginning?: number; ending?: number }) {
  const steps: Array<{ label: string; start: number; end: number; delta: number; isBalance?: boolean }> = [];
  let running = 0;
  if (typeof props.beginning === "number" && Number.isFinite(props.beginning)) {
    steps.push({ label: "Start", start: 0, end: props.beginning, delta: props.beginning, isBalance: true });
    running = props.beginning;
  }
  for (const row of props.rows) {
    const delta = num(row[props.valueKey]);
    const start = running;
    running += delta;
    steps.push({ label: text(row[props.labelKey]), start, end: running, delta });
  }
  if (typeof props.ending === "number" && Number.isFinite(props.ending)) {
    steps.push({ label: "End", start: 0, end: props.ending, delta: props.ending, isBalance: true });
  } else if (steps.length > 1) {
    steps.push({ label: "Total", start: 0, end: running, delta: running, isBalance: true });
  }

  return (
    <Canvas
      style={{ width: "100%", height: 230 }}
      draw={(cx, size) => {
        const p = palette();
        const left = 52;
        const right = 16;
        const top = 16;
        const bottom = 28;
        const w = Math.max(1, size.width - left - right);
        const h = Math.max(1, size.height - top - bottom);
        const vals = steps.flatMap(s => [s.start, s.end, 0]);
        const scale = niceAxisScale(Math.min(...vals), Math.max(...vals), 4);
        const yOf = (v: number) => top + h - ((v - scale.min) / (scale.max - scale.min || 1)) * h;

        cx.clearRect(0, 0, size.width, size.height);
        cx.font = canvasFont(11);
        for (const tick of scale.ticks) {
          const py = yOf(tick);
          cx.strokeStyle = p.borderSubtle;
          cx.lineWidth = 1;
          cx.beginPath();
          cx.moveTo(left, py);
          cx.lineTo(left + w, py);
          cx.stroke();
          cx.fillStyle = p.textMuted;
          cx.textAlign = "right";
          cx.fillText(formatAxisTick(tick), Math.round(left - 8), Math.round(py + 4));
        }

        const slot = w / Math.max(1, steps.length);
        const barW = Math.max(8, Math.min(40, slot * 0.58));
        steps.forEach((step, idx) => {
          const bx = left + idx * slot + (slot - barW) / 2;
          const y1 = yOf(step.start);
          const y2 = yOf(step.end);
          const topY = Math.min(y1, y2);
          const barH = Math.max(2, Math.abs(y2 - y1));
          cx.fillStyle = step.isBalance ? p.accent : step.delta >= 0 ? p.success : p.danger;
          const bar = new Path2D();
          bar.roundRect(bx, topY, barW, barH, 3);
          cx.fill(bar);

          if (idx < steps.length - 1 && !step.isBalance) {
            const nextX = left + (idx + 1) * slot + (slot - barW) / 2;
            cx.strokeStyle = p.borderStrong;
            cx.lineWidth = 1;
            cx.beginPath();
            cx.moveTo(bx + barW, y2);
            cx.lineTo(nextX, y2);
            cx.stroke();
          }

          cx.fillStyle = p.textMuted;
          cx.textAlign = "center";
          cx.fillText(step.label.slice(0, 9), Math.round(left + idx * slot + slot / 2), Math.round(size.height - 8));
        });
        cx.textAlign = "left";
      }}
    />
  );
}

// --- Histogram ----------------------------------------------------------------

function NativeHistogram(props: { spec: RecordRow; rows: RecordRow[]; columns: string[] }) {
  const cfg = chartConfigOf(props.spec);
  const statistic = text(cfg.statistic) || "count";
  const bins: Array<{ a: number; b: number; label: string; height: number }> = [];

  if (cfg.input === "binned" && record(cfg.x) && typeof cfg.y === "string") {
    const lowerKey = text(cfg.x.lower);
    const upperKey = text(cfg.x.upper);
    const labelKey = text(cfg.x.label);
    const yKey = cfg.y;
    const total = Math.max(1e-9, props.rows.reduce((s, r) => s + num(r[yKey]), 0));
    for (const r of props.rows) {
      const a = num(r[lowerKey]);
      const b = num(r[upperKey], a + 1);
      const count = num(r[yKey]);
      const width = Math.max(1e-9, b - a);
      bins.push({
        a,
        b,
        label: text(r[labelKey]) || `${formatAxisTick(a)}–${formatAxisTick(b)}`,
        height: statistic === "count" ? count : count / (width * (statistic === "density" ? total : 1)),
      });
    }
  } else {
    const valKey = text(cfg.x) || props.columns[0] || Object.keys(props.rows[0] ?? {})[0] || "";
    const values = props.rows.map(r => maybeNum(r[valKey])).filter((v): v is number => v !== null);
    if (values.length > 0) {
      const min = Math.min(...values);
      const max = Math.max(...values);
      const count = min === max ? 1 : Math.min(20, Math.max(3, Math.ceil(Math.sqrt(values.length))));
      const width = (max - min) / count || 1;
      for (let i = 0; i < count; i++) {
        const a = min + i * width;
        const b = min + (i + 1) * width;
        bins.push({ a, b, label: `${formatAxisTick(Math.round(a * 10) / 10)}`, height: 0 });
      }
      for (const v of values) {
        const idx = Math.min(count - 1, Math.max(0, Math.floor((v - min) / width)));
        bins[idx].height += 1;
      }
    }
  }

  return (
    <Canvas
      style={{ width: "100%", height: 220 }}
      draw={(cx, size) => {
        const p = palette();
        const left = 48;
        const right = 16;
        const top = 16;
        const bottom = 28;
        const w = Math.max(1, size.width - left - right);
        const h = Math.max(1, size.height - top - bottom);
        const maxH = Math.max(1, ...bins.map(b => b.height));
        const scale = niceAxisScale(0, maxH, 4);
        const yOf = (v: number) => top + h - ((v - scale.min) / (scale.max - scale.min || 1)) * h;

        cx.clearRect(0, 0, size.width, size.height);
        cx.font = canvasFont(11);
        for (const tick of scale.ticks) {
          const py = yOf(tick);
          cx.strokeStyle = p.borderSubtle;
          cx.lineWidth = 1;
          cx.beginPath();
          cx.moveTo(left, py);
          cx.lineTo(left + w, py);
          cx.stroke();
          cx.fillStyle = p.textMuted;
          cx.textAlign = "right";
          cx.fillText(formatAxisTick(tick), Math.round(left - 8), Math.round(py + 4));
        }

        const slot = w / Math.max(1, bins.length);
        bins.forEach((bin, i) => {
          const bx = left + i * slot + 1;
          const bw = Math.max(2, slot - 2);
          const by = yOf(bin.height);
          cx.fillStyle = p.accent;
          const rect = new Path2D();
          rect.roundRect(bx, by, bw, Math.max(0, yOf(0) - by), 2);
          cx.fill(rect);
          if (i % Math.max(1, Math.ceil(bins.length / 7)) === 0) {
            cx.fillStyle = p.textMuted;
            cx.textAlign = "center";
            cx.fillText(bin.label.slice(0, 8), Math.round(left + i * slot + slot / 2), Math.round(size.height - 8));
          }
        });
        cx.textAlign = "left";
      }}
    />
  );
}

// --- Heatmap ------------------------------------------------------------------

function NativeHeatmap(props: { spec: RecordRow; rows: RecordRow[]; columns: string[] }) {
  const cfg = chartConfigOf(props.spec);
  const xKey = text(cfg.x) || props.columns[0] || "";
  const yKey = text(cfg.y) || props.columns[1] || "";
  const vKey = text(cfg.value) || props.columns[2] || "";
  const xCats = Array.isArray(cfg.xOrder) ? cfg.xOrder.map(text) : [...new Set(props.rows.map(r => text(r[xKey])))];
  const yCats = Array.isArray(cfg.yOrder) ? cfg.yOrder.map(text) : [...new Set(props.rows.map(r => text(r[yKey])))];
  const grid = new Map<string, number | null>();
  const nums: number[] = [];
  for (const r of props.rows) {
    const val = maybeNum(r[vKey]);
    grid.set(`${text(r[xKey])}\u0000${text(r[yKey])}`, val);
    if (val !== null) nums.push(val);
  }
  const domain = Array.isArray(cfg.colorDomain) && cfg.colorDomain.length === 2
    ? [num(cfg.colorDomain[0]), num(cfg.colorDomain[1])]
    : [Math.min(0, ...nums), Math.max(1, ...nums)];
  const [minV, maxV] = domain;
  const chartH = Math.max(160, Math.min(360, yCats.length * 30 + 48));

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
      <Canvas
        style={{ width: "100%", height: chartH }}
        draw={(cx, size) => {
          const p = palette();
          const left = 78;
          const right = 16;
          const top = 10;
          const bottom = 28;
          const w = Math.max(1, size.width - left - right);
          const h = Math.max(1, size.height - top - bottom);
          const cellW = w / Math.max(1, xCats.length);
          const cellH = h / Math.max(1, yCats.length);

          cx.clearRect(0, 0, size.width, size.height);
          cx.font = canvasFont(11);

          yCats.forEach((yc, yi) => {
            const cy = top + yi * cellH;
            cx.fillStyle = p.textSecondary;
            cx.textAlign = "right";
            cx.fillText(yc.slice(0, 10), Math.round(left - 8), Math.round(cy + cellH / 2 + 4));
            xCats.forEach((xc, xi) => {
              const cxPos = left + xi * cellW;
              const val = grid.get(`${xc}\u0000${yc}`);
              const rect = new Path2D();
              rect.roundRect(cxPos + 1.5, cy + 1.5, Math.max(2, cellW - 3), Math.max(2, cellH - 3), 3);
              if (val === null || val === undefined) {
                cx.fillStyle = p.surfaceSubtle;
                cx.fill(rect);
                cx.strokeStyle = p.borderSubtle;
                cx.lineWidth = 1;
                cx.stroke(rect);
              } else {
                const ratio = Math.max(0.08, Math.min(1, (val - minV) / (maxV - minV || 1)));
                cx.globalAlpha = ratio;
                cx.fillStyle = p.accent;
                cx.fill(rect);
                cx.globalAlpha = 1;
                if (cellW >= 32 && cellH >= 20) {
                  cx.fillStyle = ratio > 0.55 ? p.actionSolidFg : p.text;
                  cx.textAlign = "center";
                  cx.fillText(formatAxisTick(Math.round(val * 10) / 10), Math.round(cxPos + cellW / 2), Math.round(cy + cellH / 2 + 4));
                }
              }
            });
          });

          cx.fillStyle = p.textMuted;
          cx.textAlign = "center";
          const xStep = Math.max(1, Math.ceil(42 / Math.max(1, cellW)));
          xCats.forEach((xc, xi) => {
            if (xi % xStep === 0 || xi === xCats.length - 1) {
              cx.fillText(xc.slice(0, 8), Math.round(left + xi * cellW + cellW / 2), Math.round(size.height - 8));
            }
          });
          cx.textAlign = "left";
        }}
      />
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.xs }}>
        <Text style={{ color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>{formatAxisTick(minV)}</Text>
        <View style={{ width: 64, height: 8, borderRadius: radii.pill, backgroundColor: palette().accent, opacity: 0.75 }} />
        <Text style={{ color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>{formatAxisTick(maxV)}</Text>
      </View>
    </View>
  );
}

// --- Box Plot (summary 5-number or raw Tukey/minMax/percentile) ---------------

interface BoxItem {
  label: string;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  outliers: number[];
}

function computeBoxes(spec: RecordRow, rows: RecordRow[], columns: string[]): BoxItem[] {
  const cfg = chartConfigOf(spec);
  const labelKey = text(cfg.x) || columns[0] || "";
  // Summary shape: 6 columns [label, min, q1, median, q3, max] or named fields
  const hasSummaryFields =
    typeof cfg.minimum === "string" ||
    typeof cfg.median === "string" ||
    (columns.length >= 6 && !cfg.y);

  if (hasSummaryFields) {
    const minK = text(cfg.minimum) || columns[1];
    const q1K = text(cfg.lowerQuartile) || columns[2];
    const medK = text(cfg.median) || columns[3];
    const q3K = text(cfg.upperQuartile) || columns[4];
    const maxK = text(cfg.maximum) || columns[5];
    return rows.map(r => ({
      label: text(r[labelKey]),
      min: num(r[minK]),
      q1: num(r[q1K]),
      median: num(r[medK]),
      q3: num(r[q3K]),
      max: num(r[maxK]),
      outliers: [],
    }));
  }

  // Raw grouped observations
  const valKey = text(cfg.y) || columns[1] || "";
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    const k = text(r[labelKey]);
    const v = maybeNum(r[valKey]);
    if (v === null) continue;
    const list = groups.get(k) ?? [];
    list.push(v);
    groups.set(k, list);
  }
  const whiskers = cfg.whiskers ?? "tukey";
  return [...groups.entries()].map(([label, values]) => {
    values.sort((a, b) => a - b);
    const q = (p: number) => {
      const i = (values.length - 1) * p;
      const f = Math.floor(i);
      return values[f] + (values[Math.ceil(i)] - values[f]) * (i - f);
    };
    const q1 = q(0.25);
    const q3 = q(0.75);
    const iqr = q3 - q1;
    const low = whiskers === "minMax" ? values[0] : values.find(v => v >= q1 - 1.5 * iqr) ?? values[0];
    const high = whiskers === "minMax" ? values[values.length - 1] : [...values].reverse().find(v => v <= q3 + 1.5 * iqr) ?? values[values.length - 1];
    return {
      label,
      min: low,
      q1,
      median: q(0.5),
      q3,
      max: high,
      outliers: values.filter(v => v < low || v > high),
    };
  });
}

function NativeBoxPlot(props: { spec: RecordRow; rows: RecordRow[]; columns: string[] }) {
  const boxes = computeBoxes(props.spec, props.rows, props.columns);
  return (
    <Canvas
      style={{ width: "100%", height: 230 }}
      draw={(cx, size) => {
        const p = palette();
        const left = 52;
        const right = 16;
        const top = 16;
        const bottom = 28;
        const w = Math.max(1, size.width - left - right);
        const h = Math.max(1, size.height - top - bottom);
        const allVals = boxes.flatMap(b => [b.min, b.max, ...b.outliers]);
        const scale = niceAxisScale(Math.min(...allVals), Math.max(...allVals), 4);
        const yOf = (v: number) => top + h - ((v - scale.min) / (scale.max - scale.min || 1)) * h;

        cx.clearRect(0, 0, size.width, size.height);
        cx.font = canvasFont(11);
        for (const tick of scale.ticks) {
          const py = yOf(tick);
          cx.strokeStyle = p.borderSubtle;
          cx.lineWidth = 1;
          cx.beginPath();
          cx.moveTo(left, py);
          cx.lineTo(left + w, py);
          cx.stroke();
          cx.fillStyle = p.textMuted;
          cx.textAlign = "right";
          cx.fillText(formatAxisTick(tick), Math.round(left - 8), Math.round(py + 4));
        }

        const slot = w / Math.max(1, boxes.length);
        const boxW = Math.max(12, Math.min(36, slot * 0.45));
        boxes.forEach((b, idx) => {
          const centerX = left + idx * slot + slot / 2;
          const color = p.gitLanes[idx % p.gitLanes.length];
          const yMin = yOf(b.min);
          const yQ1 = yOf(b.q1);
          const yMed = yOf(b.median);
          const yQ3 = yOf(b.q3);
          const yMax = yOf(b.max);

          cx.strokeStyle = color;
          cx.lineWidth = 1.5;
          // Whisker stem + caps
          cx.beginPath();
          cx.moveTo(centerX, yMin);
          cx.lineTo(centerX, yQ1);
          cx.moveTo(centerX, yQ3);
          cx.lineTo(centerX, yMax);
          cx.moveTo(centerX - boxW * 0.35, yMin);
          cx.lineTo(centerX + boxW * 0.35, yMin);
          cx.moveTo(centerX - boxW * 0.35, yMax);
          cx.lineTo(centerX + boxW * 0.35, yMax);
          cx.stroke();

          // IQR box
          const rect = new Path2D();
          rect.roundRect(centerX - boxW / 2, yQ3, boxW, Math.max(2, yQ1 - yQ3), 3);
          cx.globalAlpha = 0.2;
          cx.fillStyle = color;
          cx.fill(rect);
          cx.globalAlpha = 1;
          cx.stroke(rect);

          // Median line
          cx.lineWidth = 2.2;
          cx.beginPath();
          cx.moveTo(centerX - boxW / 2, yMed);
          cx.lineTo(centerX + boxW / 2, yMed);
          cx.stroke();

          // Outliers
          cx.fillStyle = color;
          for (const out of b.outliers) {
            cx.beginPath();
            cx.arc(centerX, yOf(out), 3, 0, Math.PI * 2);
            cx.fill();
          }

          cx.fillStyle = p.textMuted;
          cx.textAlign = "center";
          cx.fillText(b.label.slice(0, 10), Math.round(centerX), Math.round(size.height - 8));
        });
        cx.textAlign = "left";
      }}
    />
  );
}

// --- Sankey (v1 edge list OR multi-stage path aggregation) --------------------

function NativeSankey(props: { spec: RecordRow; rows: RecordRow[]; columns: string[] }) {
  const cfg = chartConfigOf(props.spec);
  const links: Array<{ source: string; target: string; value: number; sDepth?: number; tDepth?: number }> = [];
  const labelMap = new Map<string, string>();

  if (Array.isArray(cfg.stages) && cfg.stages.length >= 2) {
    const stages = cfg.stages.map(text);
    const valKey = text(cfg.value) || props.columns[props.columns.length - 1] || "value";
    const agg = new Map<string, { source: string; target: string; value: number; sDepth: number; tDepth: number }>();
    for (const r of props.rows) {
      const v = Math.max(0, num(r[valKey]));
      if (v <= 0) continue;
      for (let i = 0; i < stages.length - 1; i++) {
        const sLabel = text(r[stages[i]]);
        const tLabel = text(r[stages[i + 1]]);
        const sId = `${i}:${sLabel}`;
        const tId = `${i + 1}:${tLabel}`;
        labelMap.set(sId, sLabel);
        labelMap.set(tId, tLabel);
        const key = `${sId}->${tId}`;
        const cur = agg.get(key) ?? { source: sId, target: tId, value: 0, sDepth: i, tDepth: i + 1 };
        cur.value += v;
        agg.set(key, cur);
      }
    }
    links.push(...agg.values());
  } else {
    const srcK = text(cfg.source) || props.columns[0] || "";
    const tgtK = text(cfg.target) || props.columns[1] || "";
    const valK = text(cfg.value) || props.columns[2] || "";
    for (const r of props.rows) {
      const s = text(r[srcK]);
      const t = text(r[tgtK]);
      const v = Math.max(0, num(r[valK]));
      if (!s || !t || v <= 0) continue;
      labelMap.set(s, s);
      labelMap.set(t, t);
      links.push({ source: s, target: t, value: v });
    }
  }

  // Assign topological column depths
  const depthOf = new Map<string, number>();
  for (const l of links) {
    if (l.sDepth !== undefined) depthOf.set(l.source, l.sDepth);
    if (l.tDepth !== undefined) depthOf.set(l.target, l.tDepth);
  }
  if (depthOf.size === 0) {
    const nodes = [...labelMap.keys()];
    for (const n of nodes) depthOf.set(n, 0);
    for (let pass = 0; pass < Math.min(12, nodes.length); pass++) {
      let changed = false;
      for (const l of links) {
        const next = (depthOf.get(l.source) ?? 0) + 1;
        if (next > (depthOf.get(l.target) ?? 0)) {
          depthOf.set(l.target, next);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }

  const maxDepth = Math.max(1, ...depthOf.values());
  const columns: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const [id, d] of depthOf.entries()) columns[d].push(id);

  const nodeTotal = new Map<string, number>();
  for (const id of depthOf.keys()) {
    const outSum = links.filter(l => l.source === id).reduce((s, l) => s + l.value, 0);
    const inSum = links.filter(l => l.target === id).reduce((s, l) => s + l.value, 0);
    nodeTotal.set(id, Math.max(outSum, inSum, 1));
  }

  return (
    <Canvas
      style={{ width: "100%", height: 260 }}
      draw={(cx, size) => {
        const p = palette();
        const padX = 14;
        const padY = 16;
        const nodeW = 12;
        const gapY = 10;
        const availW = Math.max(40, size.width - padX * 2 - nodeW);
        const availH = Math.max(60, size.height - padY * 2);

        cx.clearRect(0, 0, size.width, size.height);
        const maxColSum = Math.max(
          1,
          ...columns.map(col => col.reduce((s, id) => s + (nodeTotal.get(id) ?? 0), 0)),
        );
        const maxGap = Math.max(0, ...columns.map(col => Math.max(0, col.length - 1) * gapY));
        const unitH = Math.max(0.1, (availH - maxGap) / maxColSum);

        const layout = new Map<string, { x: number; y: number; h: number; color: string; outCursor: number; inCursor: number }>();
        columns.forEach((col, cIdx) => {
          const x = padX + (cIdx / Math.max(1, maxDepth)) * availW;
          const totalH = col.reduce((s, id) => s + Math.max(6, (nodeTotal.get(id) ?? 1) * unitH), 0) + Math.max(0, col.length - 1) * gapY;
          let y = padY + Math.max(0, (availH - totalH) / 2);
          col.forEach((id, nIdx) => {
            const nh = Math.max(6, (nodeTotal.get(id) ?? 1) * unitH);
            const color = p.gitLanes[(cIdx * 3 + nIdx) % p.gitLanes.length];
            layout.set(id, { x, y, h: nh, color, outCursor: y, inCursor: y });
            y += nh + gapY;
          });
        });

        // Draw cubic Bezier ribbons
        for (const l of links) {
          const s = layout.get(l.source);
          const t = layout.get(l.target);
          if (!s || !t) continue;
          const lh = Math.max(2, l.value * unitH);
          const x0 = s.x + nodeW;
          const y0 = s.outCursor;
          const x1 = t.x;
          const y1 = t.inCursor;
          s.outCursor += lh;
          t.inCursor += lh;
          const midX = (x0 + x1) / 2;

          cx.beginPath();
          cx.moveTo(x0, y0);
          cx.bezierCurveTo(midX, y0, midX, y1, x1, y1);
          cx.lineTo(x1, y1 + lh);
          cx.bezierCurveTo(midX, y1 + lh, midX, y0 + lh, x0, y0 + lh);
          cx.closePath();
          cx.globalAlpha = 0.24;
          cx.fillStyle = s.color;
          cx.fill();
          cx.globalAlpha = 1;
        }

        // Draw nodes & labels
        cx.font = canvasFont(11, "500");
        const colStep = availW / Math.max(1, maxDepth);
        const maxLabelChars = Math.max(6, Math.floor((colStep - nodeW - 14) / 6.5));
        for (const [id, box] of layout.entries()) {
          const rect = new Path2D();
          rect.roundRect(box.x, box.y, nodeW, box.h, 3);
          cx.fillStyle = box.color;
          cx.fill(rect);

          const fullLabel = `${labelMap.get(id) ?? id} (${formatAxisTick(nodeTotal.get(id) ?? 0)})`;
          const label = fullLabel.length > maxLabelChars ? `${fullLabel.slice(0, maxLabelChars - 1)}…` : fullLabel;
          const isRightmost = (depthOf.get(id) ?? 0) === maxDepth;
          cx.fillStyle = p.text;
          cx.textAlign = isRightmost ? "right" : "left";
          cx.fillText(
            label,
            Math.round(isRightmost ? box.x - 6 : box.x + nodeW + 6),
            Math.round(box.y + box.h / 2 + 4),
          );
        }
        cx.textAlign = "left";
      }}
    />
  );
}

// --- Public Entrypoint --------------------------------------------------------

export function NativeAdvancedChart(props: {
  stateKey: string;
  spec: RecordRow;
  caption: string;
  externalFilterValue?: () => string;
  onFollowUp: FollowUp;
}) {
  const kind = resolveAdvancedKind(props.spec);
  const cfg = chartConfigOf(props.spec);
  const { rows: rawRows, columns } = normalizeRows(props.spec);

  const filterCol = typeof props.spec.filterColumn === "string" ? props.spec.filterColumn : undefined;
  const filterOptions = filterCol ? [...new Set(rawRows.map(r => text(r[filterCol])).filter(Boolean))] : [];
  const localFilter = advState(props.stateKey, "filter", filterOptions[0] ?? "");
  const activeFilter = () => (props.externalFilterValue ? props.externalFilterValue() : localFilter());

  const filteredRows = computed(() =>
    filterCol && activeFilter()
      ? rawRows.filter(r => text(r[filterCol]) === activeFilter())
      : rawRows,
  );

  const activeColumns = columns.filter(c => c !== filterCol);
  const xKey = text(cfg.x || cfg.category) || activeColumns[0] || "";
  const seriesField = typeof cfg.series === "string" ? cfg.series : undefined;
  const declaredY = Array.isArray(cfg.y)
    ? cfg.y.map(text)
    : typeof cfg.y === "string"
      ? [cfg.y]
      : typeof cfg.value === "string"
        ? [cfg.value]
        : activeColumns.slice(1);

  const prepared = computed(() => {
    const base = filteredRows();
    if (seriesField && declaredY[0]) {
      return pivotLongSeries(base, xKey, seriesField, declaredY[0]);
    }
    return { rows: base, series: declaredY.filter(Boolean) };
  });

  const selectedRow = signal<RecordRow | undefined>(undefined);
  const followUp = text(props.spec.followUp);
  const title = text(props.spec.title) || props.caption;
  const description = text(props.spec.description) || text(props.spec.summary);

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.sm }} accessibilityLabel={`native-figure-${kind}`}>
      <Header title={title} description={description} />
      {!props.externalFilterValue ? (
        <FilterStrip options={filterOptions} active={localFilter} onSelect={v => localFilter.set(v)} />
      ) : null}

      {prepared().rows.length === 0 ? (
        <Text style={{ color: palette().textMuted, fontSize: textSize(12) }}>No observations</Text>
      ) : kind === "sparkline" ? (
        <NativeSparkline rows={prepared().rows} xKey={xKey} yKey={prepared().series[0] ?? activeColumns[1] ?? ""} />
      ) : kind === "ranking" || kind === "leaderboard" || kind === "rankedList" ? (
        <NativeRanking
          stateKey={props.stateKey}
          rows={prepared().rows}
          labelKey={xKey}
          valueKey={prepared().series[0] ?? activeColumns[1] ?? ""}
          sortOrder={text(cfg.sortOrder)}
          onSelectRow={row => selectedRow.set(row)}
        />
      ) : kind === "funnel" ? (
        <NativeFunnel rows={prepared().rows} labelKey={xKey} valueKey={prepared().series[0] ?? activeColumns[1] ?? ""} />
      ) : kind === "waterfall" ? (
        <NativeWaterfall
          rows={prepared().rows}
          labelKey={xKey}
          valueKey={prepared().series[0] ?? activeColumns[1] ?? ""}
          beginning={typeof cfg.beginning === "number" ? cfg.beginning : undefined}
          ending={typeof cfg.ending === "number" ? cfg.ending : undefined}
        />
      ) : kind === "histogram" ? (
        <NativeHistogram spec={props.spec} rows={filteredRows()} columns={activeColumns} />
      ) : kind === "heatmap" ? (
        <NativeHeatmap spec={props.spec} rows={filteredRows()} columns={activeColumns} />
      ) : kind === "box-plot" || kind === "boxPlot" ? (
        <NativeBoxPlot spec={props.spec} rows={filteredRows()} columns={activeColumns} />
      ) : kind === "sankey" ? (
        <NativeSankey spec={props.spec} rows={filteredRows()} columns={activeColumns} />
      ) : (
        <NativeCartesianAdvanced
          kind={kind}
          rows={prepared().rows}
          xKey={xKey}
          series={prepared().series}
          height={typeof props.spec.height === "number" ? props.spec.height : undefined}
        />
      )}

      {followUp && selectedRow() ? (
        <View style={{ alignSelf: "flex-start" }}>
          <Button
            label={followUp}
            size="sm"
            variant="ghost"
            onPress={() => props.onFollowUp(`${followUp}\nSelected values: ${JSON.stringify(selectedRow())}`)}
          />
        </View>
      ) : null}
    </View>
  );
}

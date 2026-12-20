// Native NSH renderer for all declarative visualize figures, aligned 1:1 in
// visual design and interaction with the pre-PR-#4066 `figure-renderer` suite
// (`LayerDiagram`, `IllustratedPanel`, calendar and `WidgetView` specialist
// widgets, and crisp Canvas charts).

import { Canvas, cleanup, computed, Path2D, Scroll, signal, Text, View } from "nsh";
import type { Signal } from "nsh";
import { readFigureReaderState } from "../figureReaderStore";
import { FigureWidgetView } from "../ui/FigureWidgetView";
import { widgetSchema, type Widget } from "./figureSchema";
import { DatePicker } from "nsh/base";
import type { DatePickerValue } from "nsh/base";
import { canvasFont, compactLayout, componentWorkbenchAppearance, fontMono, palette, radii, space, textLineHeight, textSize, typeScale, uiFontWeight } from "../theme";
import { DesignSystemProvider } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { CalendarCell, CalendarGrid } from "../../../../design-system/packages/nsh-ui/src/calendar";
import { Button, SegmentedTabs } from "../ui/primitives";
import { formatAxisTick, niceAxisScale } from "./chartScale";
import type { FigureSpec } from "./figureSpec";
import {
  ADVANCED_CHART_KINDS,
  FilterStrip,
  NativeAdvancedChart,
  resetNativeAdvancedChartState,
  resolveAdvancedKind,
} from "./NativeAdvancedCharts";
import {
  NativeFlameChart,
  NativeRequestWaterfall,
  NativeSimulation,
  NativeStackTrace,
  resetNativeSpecialistState,
} from "./NativeSpecialists";
import { drawIllustration, drawLayerPlate, hasDiagramArtwork, type DrawingPath, type DrawingTone } from "./nativeArtwork";
import { desktopWheelLineHeight } from "../ui/motion";

type RecordRow = Record<string, unknown>;
type FollowUp = (prompt: string) => void;

/** Interactive figure states keyed by `figureKey`, preserved across virtual-list remounts (plan §6.2). */
const selectionStates = new Map<string, Signal<number>>();
const tabStates = new Map<string, { selected: Signal<number>; variant: Signal<number> }>();
const calendarStates = new Map<string, Signal<DatePickerValue>>();
const calendarViewStates = new Map<string, Signal<string>>();
const filterStates = new Map<string, Signal<string>>();

function filterSignal(key: string, initial: string): Signal<string> {
  let entry = filterStates.get(key);
  if (!entry) {
    entry = signal(initial);
    filterStates.set(key, entry);
  }
  return entry;
}

function calendarViewSignal(key: string, initial: string): Signal<string> {
  let entry = calendarViewStates.get(key);
  if (!entry) {
    entry = signal(initial);
    calendarViewStates.set(key, entry);
  }
  return entry;
}

function selectionSignal(key: string): Signal<number> {
  let entry = selectionStates.get(key);
  if (!entry) {
    entry = signal(-1);
    selectionStates.set(key, entry);
  }
  return entry;
}

function tabState(key: string): { selected: Signal<number>; variant: Signal<number> } {
  let entry = tabStates.get(key);
  if (!entry) {
    entry = { selected: signal(0), variant: signal(0) };
    tabStates.set(key, entry);
  }
  return entry;
}

function calendarSignal(key: string, initial: DatePickerValue): Signal<DatePickerValue> {
  let entry = calendarStates.get(key);
  if (!entry) {
    entry = signal<DatePickerValue>(initial);
    calendarStates.set(key, entry);
  }
  return entry;
}

/** Resets persisted NativeFigure interaction states (called on transcript dispose / tests). */
export function resetNativeFigureState(): void {
  selectionStates.clear();
  tabStates.clear();
  calendarStates.clear();
  calendarViewStates.clear();
  filterStates.clear();
  resetNativeSpecialistState();
  resetNativeAdvancedChartState();
}

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return JSON.stringify(value) ?? "";
}

function number(value: unknown): number {
  const result = typeof value === "number" ? value : Number(value);
  return Number.isFinite(result) ? result : 0;
}

function rowsOf(spec: Record<string, unknown>): RecordRow[] {
  if (!Array.isArray(spec.rows)) return [];
  if (spec.rows.every(row => row && typeof row === "object" && !Array.isArray(row))) return spec.rows as RecordRow[];
  const columns = Array.isArray(spec.columns) ? spec.columns.map(text) : [];
  return (spec.rows as unknown[]).flatMap(row => {
    if (!Array.isArray(row) || columns.length === 0) return [];
    return [Object.fromEntries(columns.map((column, index) => [column, row[index] ?? null]))];
  });
}

function chartSpecOf(spec: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(spec.charts)) return [spec];
  return spec.charts.flatMap(chart => (chart && typeof chart === "object" ? [chart as Record<string, unknown>] : []));
}

function chartType(spec: Record<string, unknown>): string {
  const nested = spec.spec && typeof spec.spec === "object" ? (spec.spec as Record<string, unknown>) : spec;
  return text(nested.type || spec.kind) || "bar";
}

function seriesFor(spec: Record<string, unknown>, rows: RecordRow[], xKey: string): string[] {
  const nested = spec.spec && typeof spec.spec === "object" ? (spec.spec as Record<string, unknown>) : spec;
  if (Array.isArray(nested.y)) return nested.y.map(text).filter(Boolean);
  if (typeof nested.y === "string") return [nested.y];
  const first = rows[0] ?? {};
  return Object.keys(first).filter(key => key !== xKey && typeof first[key] === "number");
}

function chartRows(spec: Record<string, unknown>): { rows: RecordRow[]; xKey: string; series: string[] } {
  const rows = rowsOf(spec);
  const nested = spec.spec && typeof spec.spec === "object" ? (spec.spec as Record<string, unknown>) : spec;
  const filter = text(spec.filterColumn);
  const filtered = filter ? rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== filter))) : rows;
  const first = filtered[0] ?? {};
  const xKey =
    text(nested.x || nested.category || nested.label) ||
    Object.keys(first).find(key => typeof first[key] !== "number") ||
    Object.keys(first)[0] ||
    "";
  return { rows: filtered, xKey, series: seriesFor(spec, filtered, xKey) };
}

function paletteSeries(): string[] {
  const p = palette();
  return p.gitLanes?.length ? [...p.gitLanes] : [p.accent, p.brandWarm, p.success, p.warning, p.danger, p.accentBorder, p.textSecondary];
}

function FigureTitle(props: { title: string; description?: string }) {
  if (!props.title && !props.description) return null;
  return (
    <View style={{ gap: 3 }}>
      {props.title ? (
        <Text style={{ color: palette().text, fontSize: textSize(typeScale.sectionTitle), lineHeight: textLineHeight(typeScale.sectionTitle, 1.35), fontWeight: uiFontWeight("600") }}>
          {props.title}
        </Text>
      ) : null}
      {props.description ? (
        <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.5) }}>
          {props.description}
        </Text>
      ) : null}
    </View>
  );
}

function FollowUpButton(props: { spec: Record<string, unknown>; row?: RecordRow; onFollowUp: FollowUp }) {
  const question = text(props.spec.followUp);
  if (!question) return null;
  return (
    <View style={{ alignSelf: "flex-start" }}>
      <Button
        label={question}
        size="xs"
        variant="ghost"
        onPress={() => {
          const suffix = props.row ? `\nSelected values: ${JSON.stringify(props.row)}` : "";
          props.onFollowUp(`${question}${suffix}`);
        }}
      />
    </View>
  );
}

// --- Charts -------------------------------------------------------------------

function ChartCanvas(props: { spec: Record<string, unknown>; rows: () => RecordRow[]; xKey: string; series: () => string[] }) {
  const type = chartType(props.spec);
  const cfg = props.spec.spec && typeof props.spec.spec === "object" ? (props.spec.spec as RecordRow) : props.spec;
  const height = Math.max(160, Math.min(360, number(props.spec.height) || 220));
  return (
    <Canvas
      accessibilityLabel={`visualize-${type}`}
      style={{ height, alignSelf: "stretch" }}
      draw={(cx, size) => {
        const rows = props.rows();
        const keys = props.series();
        if (!size.width || !size.height || !rows.length) return;
        const colors = paletteSeries();
        const p = palette();

        if (type === "pie" || type === "donut") {
          const values = rows.map(row => Math.max(0, number(row[keys[0] ?? "value"])));
          const total = values.reduce((sum, value) => sum + value, 0) || 1;
          const radius = Math.max(12, Math.min(size.width, size.height) / 2 - 12);
          const centerX = size.width / 2;
          const centerY = size.height / 2;
          let angle = -Math.PI / 2;
          values.forEach((value, index) => {
            const sweep = (value / total) * Math.PI * 2;
            cx.beginPath();
            cx.moveTo(centerX, centerY);
            cx.arc(centerX, centerY, radius, angle, angle + sweep);
            cx.closePath();
            cx.fillStyle = colors[index % colors.length];
            cx.fill();
            angle += sweep;
          });
          const innerFrac =
            typeof cfg.innerRadius === "number" && cfg.innerRadius > 0 && cfg.innerRadius < 1
              ? cfg.innerRadius
              : type === "donut"
                ? 0.58
                : 0;
          if (innerFrac > 0) {
            cx.beginPath();
            cx.arc(centerX, centerY, radius * innerFrac, 0, Math.PI * 2);
            cx.fillStyle = p.canvas;
            cx.fill();
            const cVal = text(cfg.centerValue);
            const cLbl = text(cfg.centerLabel);
            if (cVal) {
              cx.fillStyle = p.text;
              cx.font = canvasFont(16, "600");
              cx.textAlign = "center";
              cx.fillText(cVal, Math.round(centerX), Math.round(cLbl ? centerY - 2 : centerY + 5));
              if (cLbl) {
                cx.fillStyle = p.textMuted;
                cx.font = canvasFont(11);
                cx.fillText(cLbl, Math.round(centerX), Math.round(centerY + 14));
              }
              cx.textAlign = "left";
            }
          }
          return;
        }

        const uncertainty = cfg.uncertainty && typeof cfg.uncertainty === "object" ? (cfg.uncertainty as RecordRow) : undefined;
        const lowerKey = uncertainty ? text(uncertainty.lower) : "";
        const upperKey = uncertainty ? text(uncertainty.upper) : "";
        const refLines = Array.isArray(cfg.referenceLines) ? (cfg.referenceLines.filter(r => r && typeof r === "object") as RecordRow[]) : [];
        const refBands = Array.isArray(cfg.referenceBands) ? (cfg.referenceBands.filter(r => r && typeof r === "object") as RecordRow[]) : [];

        const values = [
          ...rows.flatMap(row => keys.map(key => number(row[key]))),
          ...(lowerKey ? rows.map(row => number(row[lowerKey])) : []),
          ...(upperKey ? rows.map(row => number(row[upperKey])) : []),
          ...refLines.filter(r => text(r.axis) !== "x").map(r => number(r.value)),
          ...refBands.filter(r => text(r.axis) !== "x").flatMap(r => [number(r.start ?? r.min), number(r.end ?? r.max)]),
        ];
        const rawMin = Math.min(0, ...values);
        const rawMax = Math.max(1, ...values);
        const axis = niceAxisScale(rawMin, rawMax, 4);
        const min = axis.min;
        const max = axis.max;
        cx.font = canvasFont(11);
        const yLabels = axis.ticks.map(value => ({ value, text: formatAxisTick(value) }));
        let maxLabelWidth = 24;
        for (const entry of yLabels) {
          const measured = typeof cx.measureText === "function" ? cx.measureText(entry.text).width : entry.text.length * 6.5;
          if (measured > maxLabelWidth) maxLabelWidth = measured;
        }
        const left = Math.max(38, Math.min(Math.round(size.width * 0.3), Math.ceil(maxLabelWidth) + 14));
        const right = 12;
        const top = 12;
        const bottom = 14;
        const width = Math.max(20, size.width - left - right);
        const plotHeight = Math.max(20, size.height - top - bottom);
        const y = (value: number) => top + plotHeight - ((value - min) / (max - min || 1)) * plotHeight;

        // Reference bands behind gridlines
        for (const band of refBands) {
          if (text(band.axis) === "x") continue;
          const y1 = y(number(band.end ?? band.max));
          const y2 = y(number(band.start ?? band.min));
          cx.globalAlpha = 0.1;
          cx.fillStyle = p.accent;
          cx.fillRect(left, Math.min(y1, y2), width, Math.abs(y2 - y1));
          cx.globalAlpha = 1;
        }

        cx.lineWidth = 1;
        for (const entry of yLabels) {
          const lineY = y(entry.value);
          cx.strokeStyle = entry.value === 0 ? p.border : p.borderSubtle;
          cx.beginPath();
          cx.moveTo(left, lineY);
          cx.lineTo(size.width - right, lineY);
          cx.stroke();
          cx.fillStyle = p.textMuted;
          cx.textAlign = "right";
          cx.fillText(entry.text, Math.round(left - 8), Math.round(lineY + 4));
        }
        cx.textAlign = "left";

        const slot = width / Math.max(1, rows.length);

        // Uncertainty band behind line/area
        if (lowerKey && upperKey && rows.length > 1 && text(uncertainty?.style) !== "bars") {
          cx.beginPath();
          rows.forEach((row, i) => {
            const px = left + slot * i + slot / 2;
            const py = y(number(row[upperKey]));
            if (i === 0) cx.moveTo(px, py);
            else cx.lineTo(px, py);
          });
          for (let i = rows.length - 1; i >= 0; i--) {
            cx.lineTo(left + slot * i + slot / 2, y(number(rows[i][lowerKey])));
          }
          cx.closePath();
          cx.globalAlpha = 0.14;
          cx.fillStyle = colors[0];
          cx.fill();
          cx.globalAlpha = 1;
        }

        if (type === "bar") {
          const groupWidth = Math.max(4, Math.min(48, slot * 0.64));
          const groupOffset = (slot - groupWidth) / 2;
          rows.forEach((row, index) => {
            keys.forEach((key, seriesIndex) => {
              const value = number(row[key]);
              const barSlot = groupWidth / keys.length;
              const barW = Math.max(2, barSlot - 2);
              const x = left + index * slot + groupOffset + seriesIndex * barSlot;
              const topY = Math.min(y(0), y(value));
              const barH = Math.abs(y(0) - y(value));
              cx.fillStyle = colors[seriesIndex % colors.length];
              const r = Math.min(3, barW / 2, barH);
              if (r > 0 && value >= 0) {
                const barPath = new Path2D();
                barPath.roundRect(x, topY, barW, barH, r);
                cx.fill(barPath);
              } else {
                cx.fillRect(x, topY, barW, barH);
              }
            });
          });
        } else if (type === "line" || type === "area") {
          keys.forEach((key, seriesIndex) => {
            const color = colors[seriesIndex % colors.length];
            const points = rows.map((row, index) => [left + slot * index + slot / 2, y(number(row[key]))] as const);
            if (type === "area" && points.length > 1) {
              cx.beginPath();
              points.forEach(([px, py], index) => (index === 0 ? cx.moveTo(px, py) : cx.lineTo(px, py)));
              cx.lineTo(points[points.length - 1][0], y(0));
              cx.lineTo(points[0][0], y(0));
              cx.closePath();
              cx.globalAlpha = 0.14;
              cx.fillStyle = color;
              cx.fill();
              cx.globalAlpha = 1;
            }
            cx.strokeStyle = color;
            cx.lineWidth = 2;
            cx.beginPath();
            points.forEach(([px, py], index) => {
              if (index === 0) cx.moveTo(px, py);
              else cx.lineTo(px, py);
            });
            cx.stroke();
            if (points.length <= 24) {
              points.forEach(([px, py]) => {
                cx.fillStyle = p.canvas;
                cx.beginPath();
                cx.arc(px, py, 3.2, 0, Math.PI * 2);
                cx.fill();
                cx.strokeStyle = color;
                cx.lineWidth = 1.6;
                cx.stroke();
              });
            }
          });
        } else if (type === "scatter") {
          keys.forEach((key, seriesIndex) => {
            const color = colors[seriesIndex % colors.length];
            cx.fillStyle = color;
            const pts: Array<[number, number]> = [];
            rows.forEach((row, index) => {
              const px = left + slot * index + slot / 2;
              const py = y(number(row[key]));
              pts.push([px, py]);
              cx.beginPath();
              cx.arc(px, py, 4, 0, Math.PI * 2);
              cx.fill();
            });
            // Optional linear trend line when `fit: "linear"`
            if (cfg.fit === "linear" && pts.length >= 2) {
              const n = pts.length;
              const mx = pts.reduce((s, pt) => s + pt[0], 0) / n;
              const my = pts.reduce((s, pt) => s + pt[1], 0) / n;
              const numSum = pts.reduce((s, pt) => s + (pt[0] - mx) * (pt[1] - my), 0);
              const denSum = pts.reduce((s, pt) => s + (pt[0] - mx) ** 2, 0) || 1;
              const slope = numSum / denSum;
              const x0 = pts[0][0];
              const x1 = pts[pts.length - 1][0];
              cx.strokeStyle = color;
              cx.lineWidth = 1.5;
              cx.beginPath();
              cx.moveTo(x0, my + slope * (x0 - mx));
              cx.lineTo(x1, my + slope * (x1 - mx));
              cx.stroke();
            }
          });
        }

        // Uncertainty error bars
        if (lowerKey && upperKey && text(uncertainty?.style) === "bars") {
          cx.strokeStyle = p.textSecondary;
          cx.lineWidth = 1.2;
          rows.forEach((row, i) => {
            const px = left + slot * i + slot / 2;
            const yLo = y(number(row[lowerKey]));
            const yHi = y(number(row[upperKey]));
            cx.beginPath();
            cx.moveTo(px, yLo);
            cx.lineTo(px, yHi);
            cx.moveTo(px - 4, yLo);
            cx.lineTo(px + 4, yLo);
            cx.moveTo(px - 4, yHi);
            cx.lineTo(px + 4, yHi);
            cx.stroke();
          });
        }

        // Reference lines
        for (const line of refLines) {
          if (text(line.axis) === "x") continue;
          const ry = y(number(line.value));
          cx.strokeStyle = p.warning;
          cx.lineWidth = 1.4;
          if (typeof cx.setLineDash === "function") cx.setLineDash([4, 3]);
          cx.beginPath();
          cx.moveTo(left, ry);
          cx.lineTo(size.width - right, ry);
          cx.stroke();
          if (typeof cx.setLineDash === "function") cx.setLineDash([]);
          const lbl = text(line.label);
          if (lbl) {
            cx.fillStyle = p.warning;
            cx.textAlign = "right";
            cx.fillText(lbl, Math.round(size.width - right - 4), Math.round(ry - 4));
            cx.textAlign = "left";
          }
        }

        cx.textAlign = "left";
      }}
    />
  );
}

function NativeChart(props: {
  stateKey: string;
  spec: Record<string, unknown>;
  caption: string;
  externalFilterValue?: () => string;
  onFollowUp: FollowUp;
}) {
  const allRows = rowsOf(props.spec);
  const filterCol = text(props.spec.filterColumn);
  const filterOptions = filterCol ? [...new Set(allRows.map(r => text(r[filterCol])).filter(Boolean))] : [];
  const localFilter = filterSignal(props.stateKey, filterOptions[0] ?? "");
  const activeFilter = () => (props.externalFilterValue ? props.externalFilterValue() : localFilter());

  const nested = props.spec.spec && typeof props.spec.spec === "object" ? (props.spec.spec as RecordRow) : props.spec;
  const baseData = chartRows(props.spec);
  const rows = computed(() => {
    let list = filterCol && activeFilter()
      ? allRows.filter(r => text(r[filterCol]) === activeFilter())
      : allRows;
    if (filterCol) {
      list = list.map(row => Object.fromEntries(Object.entries(row).filter(([k]) => k !== filterCol)));
    }
    const sortOrder = text(nested.sortOrder);
    const primaryKey = baseData.series[0];
    if (primaryKey && (sortOrder === "ascending" || sortOrder === "descending")) {
      list = [...list].sort((a, b) =>
        sortOrder === "ascending" ? number(a[primaryKey]) - number(b[primaryKey]) : number(b[primaryKey]) - number(a[primaryKey]),
      );
    }
    return list;
  });
  const series = computed(() => {
    const s = seriesFor(props.spec, rows(), baseData.xKey);
    return s.length ? s : baseData.series;
  });

  const selected = selectionSignal(props.stateKey);
  const title = text(props.spec.title);
  const type = chartType(props.spec);
  const isCircular = type === "pie" || type === "donut";
  const colors = () => paletteSeries();
  const xLabels = computed(() => {
    const list = rows();
    const xStep = Math.max(1, Math.ceil(list.length / 8));
    return list.filter((_, index) => index % xStep === 0 || index === list.length - 1).map(row => text(row[baseData.xKey]));
  });
  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.sm }} accessibilityLabel={`native-figure-${type}`}>
      <FigureTitle title={title} description={text(props.spec.description) || text(props.spec.summary)} />
      {!props.externalFilterValue ? (
        <FilterStrip options={filterOptions} active={localFilter} onSelect={v => { localFilter.set(v); selected.set(-1); }} />
      ) : null}
      {rows().length && series().length ? (
        <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
          <ChartCanvas spec={props.spec} rows={rows} xKey={baseData.xKey} series={series} />
          {!isCircular && xLabels().length > 0 ? (
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                paddingLeft: 48,
                paddingRight: 16,
                gap: space.xs,
              }}
            >
              {xLabels().map(label => (
                <Text
                  style={{
                    color: palette().textMuted,
                    fontSize: textSize(11),
                    lineHeight: textLineHeight(11, 1.25),
                  }}
                >
                  {label}
                </Text>
              ))}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
            {(isCircular
              ? rows().map(row => text(row[baseData.xKey]))
              : series()
            ).map((label, index) => (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View style={{ width: 8, height: 8, borderRadius: radii.pill, backgroundColor: colors()[index % colors().length] }} />
                <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3) }}>{label}</Text>
              </View>
            ))}
          </View>
        </View>
      ) : (
        <EmptyFigure />
      )}
      {rows().length && text(props.spec.followUp) ? (
        <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal scrollbar={false} style={{ maxWidth: "100%" }}>
          <View style={{ flexDirection: "row", gap: space.xs }}>
            {rows().map((row, index) => (
              <Button
                label={text(row[baseData.xKey]) || String(index + 1)}
                size="xs"
                variant={selected() === index ? "primary" : "ghost"}
                onPress={() => selected.set(index)}
              />
            ))}
          </View>
        </Scroll>
      ) : null}
      <FollowUpButton spec={props.spec} row={selected() >= 0 ? rows()[selected()] : undefined} onFollowUp={props.onFollowUp} />
    </View>
  );
}

function EmptyFigure() {
  return <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>No observations</Text>;
}

// --- Table --------------------------------------------------------------------

function NativeTable(props: { stateKey: string; spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const rows = rowsOf(props.spec);
  const columns = Array.isArray(props.spec.columns) ? props.spec.columns.map(text) : Object.keys(rows[0] ?? {});
  const selected = selectionSignal(props.stateKey);
  const wide = columns.length > 4;
  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
      <FigureTitle title={text(props.spec.title) || props.caption} description={text(props.spec.description)} />
      <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal scrollbar={false} style={{ maxWidth: "100%" }} contentStyle={{ width: wide ? undefined : "100%", minWidth: "100%" }}>
        <View style={{ width: wide ? undefined : "100%", minWidth: "100%", borderWidth: 1, borderColor: palette().borderSubtle, borderRadius: radii.md, overflow: "hidden" }}>
          <View style={{ flexDirection: "row", backgroundColor: palette().surfaceSubtle }}>
            {columns.map(column => (
              <Text style={{ flex: 1, minWidth: wide ? 112 : 0, flexShrink: 1, paddingHorizontal: space.md, paddingVertical: space.sm, color: palette().textSecondary, fontSize: textSize(12), fontWeight: uiFontWeight("600") }}>
                {column}
              </Text>
            ))}
          </View>
          {rows.map((row, index) => (
            <View
              style={{
                flexDirection: "row",
                backgroundColor: selected() === index ? palette().accentSoft : "transparent",
                borderTopWidth: 1,
                borderTopColor: palette().borderSubtle,
              }}
              onPress={() => selected.set(index)}
            >
              {columns.map(column => (
                <Text
                  style={{
                    flex: 1,
                    minWidth: wide ? 112 : 0,
                    flexShrink: 1,
                    paddingHorizontal: space.md,
                    paddingVertical: space.sm,
                    color: palette().text,
                    fontSize: textSize(13),
                    lineHeight: textLineHeight(13, 1.4),
                  }}
                >
                  {text(row[column]) || "—"}
                </Text>
              ))}
            </View>
          ))}
        </View>
      </Scroll>
      <FollowUpButton spec={props.spec} row={selected() >= 0 ? rows[selected()] : undefined} onFollowUp={props.onFollowUp} />
    </View>
  );
}

// --- Interactive Isometric 3D LayerDiagram (`kind: "layers"`) -----------------

function NativeLayers(props: { stateKey: string; spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const layers = Array.isArray(props.spec.layers)
    ? (props.spec.layers.filter(layer => layer && typeof layer === "object") as RecordRow[])
    : [];
  const { selected } = tabState(props.stateKey);
  const containerWidth = signal(0);
  const stacked = () => compactLayout() || (containerWidth() > 0 && containerWidth() < 520);
  const activeIndex = () => Math.min(selected(), Math.max(0, layers.length - 1));
  const active = () => layers[activeIndex()] ?? {};
  const modules = () => (Array.isArray(active().modules) ? (active().modules as unknown[]).map(text).filter(Boolean) : []);

  return (
    <View
      accessibilityLabel={`native-layers-${props.stateKey}`}
      onLayout={event => {
        const next = Math.round(event.bounds.size.width);
        if (next > 0 && next !== containerWidth()) containerWidth.set(next);
      }}
      style={{ width: "100%", minWidth: 0, gap: space.sm }}
    >
      <FigureTitle title={props.caption || text(props.spec.title)} description={text(props.spec.description)} />
      <View
        style={{
          flexDirection: stacked() ? "column" : "row",
          alignItems: stacked() ? "stretch" : "center",
          gap: stacked() ? space.md : space.xl,
          paddingVertical: space.sm,
        }}
      >
        <View style={{ flex: stacked() ? undefined : 1.12, minWidth: 0, gap: 2 }}>
          {layers.map((entry, index) => {
            const isSelected = () => activeIndex() === index;
            const name = text(entry.name) || text(entry.title) || `Layer ${index + 1}`;
            return (
              <View
                role="radio"
                accessibilityState={{ selected: isSelected(), checked: isSelected() }}
                onPress={() => selected.set(index)}
                hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.md,
                  paddingVertical: 4,
                  paddingHorizontal: space.xs,
                  borderRadius: radii.sm,
                  cursor: "pointer",
                }}
              >
                <Canvas
                  style={{ width: compactLayout() ? 88 : 112, height: compactLayout() ? 32 : 40 }}
                  draw={(cx, size) => drawLayerPlate(cx, size.width, size.height, palette(), isSelected())}
                />
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: isSelected() ? palette().text : palette().textSecondary,
                    fontSize: textSize(13),
                    lineHeight: textLineHeight(13, 1.35),
                    fontWeight: uiFontWeight(isSelected() ? "600" : "400"),
                  }}
                >
                  {name}
                </Text>
              </View>
            );
          })}
        </View>
        <View
          style={{
            flex: stacked() ? undefined : 1,
            minWidth: 0,
            borderLeftWidth: stacked() ? 0 : 1,
            borderTopWidth: stacked() ? 1 : 0,
            borderColor: palette().borderSubtle,
            paddingLeft: stacked() ? 0 : space.lg,
            paddingTop: stacked() ? space.md : 0,
            gap: space.xs,
          }}
        >
          <Text style={{ color: palette().text, fontSize: textSize(15), lineHeight: textLineHeight(15, 1.35), fontWeight: uiFontWeight("600") }}>
            {text(active().name) || text(active().title)}
          </Text>
          <If when={text(active().summary) || text(active().text)}>
            <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.55) }}>
              {text(active().summary) || text(active().text)}
            </Text>
          </If>
          <If when={text(active().path)}>
            <Text
              style={{
                marginTop: space.xs,
                color: palette().textMuted,
                fontFamily: fontMono(),
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.4),
              }}
            >
              {text(active().path)}
            </Text>
          </If>
          <If when={modules().length > 0}>
            <View style={{ gap: 2, paddingTop: 2 }}>
              <Each of={modules().map((name, index) => ({ name, index }))} key={item => `${activeIndex()}:${item.index}`}>
                {item => {
                  const last = () => item().index === modules().length - 1;
                  return (
                    <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0 }}>
                      <View style={{ width: 16, height: 20, position: "relative" }}>
                        <View
                          style={{
                            position: "absolute",
                            left: 4,
                            top: 0,
                            bottom: last() ? 10 : 0,
                            width: 1,
                            backgroundColor: palette().border,
                          }}
                        />
                        <View
                          style={{
                            position: "absolute",
                            left: 4,
                            top: 10,
                            width: 9,
                            height: 1,
                            backgroundColor: palette().border,
                          }}
                        />
                      </View>
                      <Text
                        style={{
                          flex: 1,
                          minWidth: 0,
                          color: palette().textSecondary,
                          fontFamily: fontMono(),
                          fontSize: textSize(12),
                          lineHeight: textLineHeight(12, 1.45),
                        }}
                      >
                        {item().name}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </View>
      <FollowUpButton spec={props.spec} onFollowUp={props.onFollowUp} />
    </View>
  );
}

// --- IllustratedPanel (`kind: "tabs"` with nodes/drawing/outline/variants) ----

function parseDrawingPaths(raw: unknown): DrawingPath[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: DrawingPath[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as RecordRow;
    if (typeof entry.d !== "string" || !entry.d) continue;
    const tone = (["face", "side", "inset", "accent", "solid"].includes(String(entry.tone)) ? entry.tone : "face") as DrawingTone;
    out.push({ d: entry.d, tone });
  }
  return out.length ? out : undefined;
}

function FlowDiagram(props: { nodes: RecordRow[] }) {
  const containerWidth = signal(0);
  const illustrated = () =>
    props.nodes.some(node => (typeof node.icon === "string" && hasDiagramArtwork(node.icon)) || Boolean(parseDrawingPaths(node.drawing)));
  const stacked = () =>
    compactLayout() || (containerWidth() > 0 && containerWidth() < Math.max(360, props.nodes.length * 135));

  return (
    <View
      onLayout={event => {
        const next = Math.round(event.bounds.size.width);
        if (next > 0 && next !== containerWidth()) containerWidth.set(next);
      }}
      style={{
        width: "100%",
        minWidth: 0,
        flexDirection: stacked() ? "column" : "row",
        alignItems: stacked() ? "stretch" : "flex-start",
        gap: stacked() ? space.xs : 0,
        paddingVertical: space.xs,
      }}
    >
      {props.nodes.map((node, index) => {
        const icon = typeof node.icon === "string" && hasDiagramArtwork(node.icon) ? node.icon : undefined;
        const drawing = parseDrawingPaths(node.drawing);
        const showArrow = index < props.nodes.length - 1;
        return (
          <>
            <View
              style={{
                flex: stacked() ? undefined : 1,
                minWidth: 0,
                flexDirection: stacked() ? "row" : "column",
                alignItems: "center",
                gap: stacked() ? space.md : space.xs,
              }}
            >
              <If when={Boolean(icon || drawing)}>
                <Canvas
                  style={{
                    width: stacked() ? 92 : 124,
                    height: stacked() ? 60 : 80,
                    maxWidth: "100%",
                  }}
                  draw={(cx, size) => drawIllustration(cx, size.width, size.height, palette(), { icon, drawing })}
                />
              </If>
              <View style={{ flex: stacked() ? 1 : undefined, minWidth: 0, alignItems: stacked() ? "flex-start" : "center", gap: 2 }}>
                <Text
                  style={{
                    color: palette().text,
                    fontSize: textSize(13),
                    lineHeight: textLineHeight(13, 1.35),
                    fontWeight: uiFontWeight("600"),
                    textAlign: stacked() ? "left" : "center",
                  }}
                >
                  {text(node.title) || text(node)}
                </Text>
                <If when={text(node.caption)}>
                  <Text
                    style={{
                      color: palette().textMuted,
                      fontSize: textSize(12),
                      lineHeight: textLineHeight(12, 1.4),
                      textAlign: stacked() ? "left" : "center",
                    }}
                  >
                    {text(node.caption)}
                  </Text>
                </If>
              </View>
            </View>
            <If when={showArrow}>
              <View
                style={{
                  alignItems: "center",
                  justifyContent: "center",
                  paddingTop: stacked() ? 0 : illustrated() ? 32 : 2,
                  paddingHorizontal: stacked() ? 0 : 4,
                  paddingLeft: stacked() ? 42 : 4,
                }}
              >
                <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1) }}>
                  {stacked() ? "↓" : "→"}
                </Text>
              </View>
            </If>
          </>
        );
      })}
    </View>
  );
}

function OutlineTimeline(props: { items: RecordRow[] }) {
  return (
    <View style={{ width: "100%", minWidth: 0, paddingVertical: 2 }}>
      {props.items.map((row, index) => {
        const first = index === 0;
        const last = index === props.items.length - 1;
        const highlight = Boolean(row.highlight);
        return (
          <View style={{ flexDirection: "row", alignItems: "stretch", minWidth: 0 }}>
            <View style={{ width: 16, alignItems: "center" }}>
              <View style={{ width: 1, height: 15, backgroundColor: first ? "transparent" : palette().border }} />
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: radii.pill,
                  borderWidth: 1.5,
                  borderColor: highlight ? palette().accent : palette().borderStrong,
                  backgroundColor: highlight ? palette().accent : palette().canvas,
                }}
              />
              <View style={{ width: 1, flex: 1, backgroundColor: last ? "transparent" : palette().border }} />
            </View>
            <View
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: compactLayout() ? "column" : "row",
                gap: compactLayout() ? 2 : space.md,
                paddingLeft: space.md,
                paddingVertical: space.sm,
                borderBottomWidth: last ? 0 : 1,
                borderColor: palette().borderSubtle,
              }}
            >
              <View style={{ flex: compactLayout() ? undefined : 0.9, minWidth: 0, gap: 2 }}>
                <Text style={{ color: palette().text, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.4), fontWeight: uiFontWeight("600") }}>
                  {text(row.title)}
                </Text>
                <If when={text(row.path)}>
                  <Text style={{ color: palette().textMuted, fontFamily: fontMono(), fontSize: textSize(11), lineHeight: textLineHeight(11, 1.35) }}>
                    {text(row.path)}
                  </Text>
                </If>
              </View>
              <Text style={{ flex: compactLayout() ? undefined : 1.1, minWidth: 0, color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.5) }}>
                {text(row.summary)}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}

function NativeTabs(props: { stateKey: string; spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const panels = Array.isArray(props.spec.panels)
    ? (props.spec.panels.filter(panel => panel && typeof panel === "object") as RecordRow[])
    : [];
  const { selected, variant: variantSelected } = tabState(props.stateKey);
  const panel = computed<RecordRow>(() => panels[selected()] ?? {});
  const options = panels.map((entry, index) => ({ value: String(index), label: text(entry.title) || `Panel ${index + 1}` }));
  const variants = computed<RecordRow[]>(() =>
    Array.isArray(panel().variants)
      ? (panel().variants as unknown[]).filter(variant => variant && typeof variant === "object") as RecordRow[]
      : [],
  );
  const activeVariant = computed<RecordRow>(
    () => variants()[Math.min(variantSelected(), Math.max(0, variants().length - 1))] ?? {},
  );
  const changesDiagram = computed(() => variants().some(v => Array.isArray(v.nodes) && v.nodes.length > 0));
  const diagramNodes = computed<RecordRow[]>(() => {
    const raw = Array.isArray(activeVariant().nodes) ? activeVariant().nodes : panel().nodes;
    return Array.isArray(raw) ? (raw.filter(n => n && typeof n === "object") as RecordRow[]) : [];
  });
  const outlineRows = computed<RecordRow[]>(() => {
    const raw = panel().outline;
    return Array.isArray(raw) ? (raw.filter((row: unknown) => Boolean(row && typeof row === "object")) as RecordRow[]) : [];
  });

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.sm }}>
      <FigureTitle title={props.caption || text(props.spec.title)} description={text(props.spec.description)} />
      <If when={options.length > 1}>
        <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal scrollbar={false} style={{ maxWidth: "100%", minWidth: 0 }}>
          <SegmentedTabs
            value={String(selected())}
            options={options}
            onChange={value => {
              variantSelected.set(0);
              selected.set(Number(value));
            }}
          />
        </Scroll>
      </If>
      <View style={{ width: "100%", minWidth: 0, gap: space.sm }}>
        <If when={Boolean(text(panel().text))}>
          <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.55) }}>
            {text(panel().text)}
          </Text>
        </If>
        <If when={diagramNodes().length > 0 && !changesDiagram()}>
          <FlowDiagram nodes={diagramNodes()} />
        </If>
        <If when={outlineRows().length > 0}>
          <OutlineTimeline items={outlineRows()} />
        </If>
        <If when={variants().length > 0}>
          <View style={{ width: "100%", minWidth: 0, gap: space.sm }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
              {variants().map((choice, index) => {
                const active = () => Math.min(variantSelected(), variants().length - 1) === index;
                return (
                  <Button
                    label={text(choice.label) || `Option ${index + 1}`}
                    size="xs"
                    variant={active() ? "primary" : "outline"}
                    onPress={() => variantSelected.set(index)}
                  />
                );
              })}
            </View>
            <If when={diagramNodes().length > 0 && changesDiagram()}>
              <FlowDiagram nodes={diagramNodes()} />
            </If>
            <View style={{ gap: space.xs }}>
              <If when={Array.isArray(activeVariant().steps) && (activeVariant().steps as unknown[]).length > 0}>
                <Text style={{ color: palette().text, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.45), fontWeight: uiFontWeight("600") }}>
                  {(activeVariant().steps as unknown[]).map(text).filter(Boolean).join(" → ")}
                </Text>
              </If>
              <If when={Boolean(text(activeVariant().detail))}>
                <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.5) }}>
                  {text(activeVariant().detail)}
                </Text>
              </If>
            </View>
          </View>
        </If>
        {panel().progress && typeof panel().progress === "object" ? (
          <View style={{ gap: space.xs }}>
            <Text style={{ color: palette().textSecondary, fontSize: textSize(12) }}>{text((panel().progress as RecordRow).label)}</Text>
            <View style={{ height: 6, borderRadius: radii.pill, backgroundColor: palette().borderSubtle, overflow: "hidden" }}>
              <View
                style={{
                  width: `${Math.max(0, Math.min(1, number((panel().progress as RecordRow).value) / Math.max(1, number((panel().progress as RecordRow).max)))) * 100}%`,
                  height: 6,
                  borderRadius: radii.pill,
                  backgroundColor: palette().accent,
                }}
              />
            </View>
          </View>
        ) : null}
        {Array.isArray(panel().fields) ? (
          <View style={{ gap: space.xs }}>
            {(panel().fields as unknown[]).map(field => (
              <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>
                {`${text((field as RecordRow)?.label)}${text((field as RecordRow)?.value) ? ` · ${text((field as RecordRow)?.value)}` : ""}`}
              </Text>
            ))}
          </View>
        ) : null}
        {Array.isArray(panel().rows) ? (
          <NativeTable stateKey={`${props.stateKey}:panel-table:${selected()}`} spec={panel()} caption="" onFollowUp={props.onFollowUp} />
        ) : null}
      </View>
      <FollowUpButton spec={panel()} onFollowUp={props.onFollowUp} />
    </View>
  );
}

// --- Calendar (`kind: "calendar"`) --------------------------------------------

function shiftCalendarDate(iso: string, view: string, step: number): string {
  const base = /^\d{4}-\d{2}-\d{2}/.test(iso) ? new Date(iso.slice(0, 10) + "T12:00:00Z") : new Date();
  if (view === "month") base.setUTCMonth(base.getUTCMonth() + step);
  else if (view === "week") base.setUTCDate(base.getUTCDate() + step * 7);
  else base.setUTCDate(base.getUTCDate() + step);
  const y = base.getUTCFullYear();
  const m = String(base.getUTCMonth() + 1).padStart(2, "0");
  const d = String(base.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function NativeCalendar(props: { stateKey: string; spec: Record<string, unknown>; caption: string; onFollowUp: FollowUp }) {
  const initial = props.spec.anchor || props.spec.date;
  const initialDate = typeof initial === "string" ? initial : null;
  const value = calendarSignal(props.stateKey, initialDate);
  const viewMode = calendarViewSignal(props.stateKey, text(props.spec.view) || "day");
  const nowClock = text(props.spec.now);
  const events: RecordRow[] = Array.isArray(props.spec.events)
    ? (props.spec.events.filter(event => event && typeof event === "object") as RecordRow[])
    : Array.isArray(props.spec.rows)
      ? (props.spec.rows as unknown[]).flatMap(row =>
          Array.isArray(row) && row.length >= 3
            ? [{ start: text(row[0]), end: text(row[1]), title: text(row[2]) }]
            : [],
        )
      : [];

  const defaultMonth = initialDate ?? (
    events
      .map(event => text(event.start).slice(0, 10))
      .find(candidate => /^\d{4}-\d{2}-\d{2}$/.test(candidate)) ?? null
  );

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.sm }} accessibilityLabel="native-figure-calendar">
      <FigureTitle title={text(props.spec.title) || props.caption} description={text(props.spec.timeZone)} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
        <Button
          label="‹"
          size="xs"
          variant="ghost"
          onPress={() => value.set(shiftCalendarDate(text(value()) || defaultMonth || "2026-01-01", viewMode(), -1))}
        />
        <DesignSystemProvider appearance={componentWorkbenchAppearance()}>
          <DatePicker
            value={value()}
            defaultMonth={defaultMonth}
            onChange={({ value: next }) => value.set(next)}
            cleanable
            trigger={<CalendarCell date={{ value: text(value()), placeholder: "Choose a date" }} />}
          />
        </DesignSystemProvider>
        <Button
          label="›"
          size="xs"
          variant="ghost"
          onPress={() => value.set(shiftCalendarDate(text(value()) || defaultMonth || "2026-01-01", viewMode(), 1))}
        />
        <SegmentedTabs
          value={viewMode()}
          options={[
            { value: "day", label: "Day" },
            { value: "week", label: "Week" },
            { value: "month", label: "Month" },
          ]}
          onChange={v => viewMode.set(v)}
        />
      </View>
      {nowClock ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <View style={{ width: 6, height: 6, borderRadius: radii.pill, backgroundColor: palette().danger }} />
          <Text style={{ color: palette().danger, fontSize: textSize(11), fontFamily: fontMono(), fontWeight: "600" }}>
            {`Now ${nowClock}`}
          </Text>
        </View>
      ) : null}
      {events.length ? (
        <DesignSystemProvider appearance={componentWorkbenchAppearance()}>
          <CalendarGrid columns={1} style={{ width: "100%", gap: space.xs }}>
            {events.map(event => {
              const start = text(event.start).replace("T", " ");
              const end = text(event.end).replace("T", " ");
              return <CalendarCell agenda={{
                time: end ? `${start} – ${end.split(" ").pop()}` : start,
                title: `${text(event.title)}${event.video ? " ▷" : ""}`,
                description: text(event.detail),
                past: Boolean(nowClock && end && end <= nowClock),
              }} />;
            })}
          </CalendarGrid>
        </DesignSystemProvider>
      ) : (
        <Text style={{ color: palette().textMuted, fontSize: textSize(12) }}>
          {text(props.spec.emptyLabel) || "No observations"}
        </Text>
      )}
      <FollowUpButton spec={props.spec} onFollowUp={props.onFollowUp} />
    </View>
  );
}

// --- Dispatch -----------------------------------------------------------------

function renderChartItem(
  stateKey: string,
  chart: Record<string, unknown>,
  caption: string,
  onFollowUp: FollowUp,
  externalFilterValue?: () => string,
) {
  const advKind = resolveAdvancedKind(chart);
  if (ADVANCED_CHART_KINDS.has(advKind)) {
    return (
      <NativeAdvancedChart
        stateKey={stateKey}
        spec={chart}
        caption={caption}
        externalFilterValue={externalFilterValue}
        onFollowUp={onFollowUp}
      />
    );
  }
  return (
    <NativeChart
      stateKey={stateKey}
      spec={chart}
      caption={caption}
      externalFilterValue={externalFilterValue}
      onFollowUp={onFollowUp}
    />
  );
}

function NativeSpec(props: { stateKey: string; figure: FigureSpec; onFollowUp: FollowUp }) {
  const kind = text(props.figure.spec.kind);
  if (kind === "table") return <NativeTable stateKey={`${props.stateKey}:table`} spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;
  if (kind === "layers") return <NativeLayers stateKey={`${props.stateKey}:layers`} spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;
  if (kind === "tabs") return <NativeTabs stateKey={`${props.stateKey}:tabs`} spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;
  if (kind === "calendar") return <NativeCalendar stateKey={`${props.stateKey}:calendar`} spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;
  if (kind === "request-waterfall") return <NativeRequestWaterfall stateKey={`${props.stateKey}:waterfall`} spec={props.figure.spec} caption={props.figure.caption} />;
  if (kind === "flame-chart") return <NativeFlameChart stateKey={`${props.stateKey}:flame`} spec={props.figure.spec} caption={props.figure.caption} />;
  if (kind === "stack-trace") return <NativeStackTrace stateKey={`${props.stateKey}:stack`} spec={props.figure.spec} caption={props.figure.caption} />;
  if (kind === "simulation") return <NativeSimulation stateKey={`${props.stateKey}:sim`} spec={props.figure.spec} caption={props.figure.caption} onFollowUp={props.onFollowUp} />;

  const charts = chartSpecOf(props.figure.spec);
  const sharedFilterCol = charts.length > 1 ? text(props.figure.spec.filterColumn) : "";
  if (sharedFilterCol) {
    const options = [
      ...new Set(
        charts.flatMap(c => rowsOf(c).map(r => text(r[sharedFilterCol]))).filter(Boolean),
      ),
    ];
    const sharedFilter = filterSignal(`${props.stateKey}:shared-filter`, options[0] ?? "");
    return (
      <View style={{ width: "100%", minWidth: 0, gap: space.md }}>
        <FilterStrip options={options} active={sharedFilter} onSelect={v => sharedFilter.set(v)} />
        {charts.map((chart, chartIndex) =>
          renderChartItem(
            `${props.stateKey}:chart:${chartIndex}`,
            { ...chart, filterColumn: sharedFilterCol },
            props.figure.caption,
            props.onFollowUp,
            sharedFilter,
          ),
        )}
      </View>
    );
  }
  return charts.map((chart, chartIndex) =>
    renderChartItem(`${props.stateKey}:chart:${chartIndex}`, chart, props.figure.caption, props.onFollowUp),
  );
}

function isEditorialKind(figure: FigureSpec): boolean {
  const kind = text(figure.spec.kind);
  return kind === "layers" || kind === "tabs";
}

function NativeLibraryWidget(props: { data: Widget; title: string; readerKey: string; onFollowUp: FollowUp }) {
  const initial = signal<Record<string, string> | null>(null);
  let mounted = true;
  cleanup(() => { mounted = false; });
  void readFigureReaderState(props.readerKey).then(state => {
    if (mounted) initial.set(state?.widget ?? {});
  });
  return <If when={initial()}>{snapshot => <FigureWidgetView showCaption onFollowUp={props.onFollowUp}
    figure={{ data: props.data, title: props.title, readerKey: props.readerKey, initial: snapshot() }} />}</If>;
}

export function NativeFigure(props: { figureKey: string; figures: FigureSpec[]; onFollowUp: FollowUp;
  readerKey?: string; title?: string; testID?: string }) {
  const editorial = () => props.figures.length === 1 && isEditorialKind(props.figures[0]);
  return (
    <View
      testID={props.testID}
      accessibilityLabel={`native-figure-${props.figureKey}`}
      style={{
        gap: space.md,
        width: "100%",
        minWidth: 0,
        maxWidth: "100%",
        padding: editorial() ? 0 : space.md,
        borderRadius: editorial() ? 0 : radii.md,
        borderWidth: editorial() ? 0 : 1,
        borderColor: palette().borderSubtle,
        backgroundColor: editorial() ? "transparent" : palette().canvas,
      }}
    >
      {props.figures.map((figure, index) => {
        const widget = widgetSchema.safeParse(figure.spec);
        if (widget.success) {
          const base = props.readerKey ?? `openbitfun.nsh.figure-reader.v1:${props.figureKey}`;
          const readerKey = props.figures.length === 1 ? base : `${base}:${index}`;
          return <NativeLibraryWidget data={widget.data} readerKey={readerKey}
            title={figure.caption || props.title || ""} onFollowUp={props.onFollowUp} />;
        }
        const kind = text(figure.spec.kind);
        const ownsCaption =
          kind === "layers" ||
          kind === "tabs" ||
          kind === "table" ||
          kind === "calendar" ||
          kind === "request-waterfall" ||
          kind === "flame-chart" ||
          kind === "stack-trace" ||
          kind === "simulation" ||
          ADVANCED_CHART_KINDS.has(resolveAdvancedKind(figure.spec));
        return (
          <View style={{ width: "100%", minWidth: 0, gap: space.sm }}>
            <If when={Boolean(figure.caption) && !ownsCaption}>
              <Text style={{ color: palette().text, fontSize: textSize(15), lineHeight: textLineHeight(15, 1.35), fontWeight: uiFontWeight("600") }}>
                {figure.caption}
              </Text>
            </If>
            <NativeSpec stateKey={`${props.figureKey}:${index}`} figure={figure} onFollowUp={props.onFollowUp} />
          </View>
        );
      })}
    </View>
  );
}

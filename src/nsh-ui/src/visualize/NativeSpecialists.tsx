// Native NSH specialist widgets matching pre-PR-#4066 `WidgetView.tsx` and
// `VisualStackTrace.tsx`: request-waterfall, flame-chart, stack-trace, and simulation.

import { Canvas, computed, Path2D, Scroll, signal, Text, View } from "nsh";
import type { Signal } from "nsh";
import { Input, Slider } from "nsh/base";
import { canvasFont, compactLayout, controlHeight, fontMono, inputFontSans, layout, palette, radii, space, textLineHeight, textSize, typeScale, uiFontWeight } from "../theme";
import { Button, SegmentedTabs } from "../ui/primitives";
import { formatAxisTick, niceAxisScale } from "./chartScale";
import { desktopWheelLineHeight } from "../ui/motion";

type RecordRow = Record<string, unknown>;
type FollowUp = (prompt: string) => void;

const specialistStates = new Map<string, Record<string, Signal<string>>>();

function stateField(stateKey: string, field: string, initial: string): Signal<string> {
  let bucket = specialistStates.get(stateKey);
  if (!bucket) {
    bucket = {};
    specialistStates.set(stateKey, bucket);
  }
  if (!bucket[field]) bucket[field] = signal(initial);
  return bucket[field];
}

export function resetNativeSpecialistState(): void {
  specialistStates.clear();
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

function fmtMs(value: number): string {
  if (!Number.isFinite(value)) return "0 ms";
  const rounded = Math.abs(value) >= 100 ? Math.round(value) : Math.round(value * 100) / 100;
  return `${formatAxisTick(rounded)} ms`;
}

function hashColor(label: string, series: readonly string[], fallback: string): string {
  let hash = 0;
  for (let i = 0; i < label.length; i++) hash = (hash * 31 + label.charCodeAt(i)) >>> 0;
  return series[hash % Math.max(1, series.length)] ?? fallback;
}

function SpecialistHeader(props: { title: string; description?: string }) {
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

function SearchBox(props: { value: () => string; onChange: (next: string) => void; placeholder?: string }) {
  return (
    <Input
      value={props.value()}
      placeholder={props.placeholder ?? "Search"}
      style={{
        width: 160,
        maxWidth: "100%",
        flexShrink: 1,
        minHeight: compactLayout() ? layout.touchTarget : controlHeight.sm,
        paddingHorizontal: space.sm,
        paddingVertical: 4,
        borderRadius: radii.sm,
        borderWidth: 1,
        borderColor: palette().border,
        backgroundColor: palette().inputBg,
        fontFamily: inputFontSans(),
        fontSize: compactLayout() ? Math.max(16, textSize(12)) : textSize(12),
        color: palette().text,
        placeholderColor: palette().textMuted,
        caretColor: palette().accent,
      }}
      onChange={event => props.onChange(event.value)}
    />
  );
}

// --- Request Waterfall --------------------------------------------------------

interface SpanItem {
  id: string;
  name: string;
  startMs: number;
  durationMs: number;
  parentId?: string;
  service?: string;
  status?: string;
  attributes?: Record<string, unknown>;
}

interface AnalyzedSpan extends SpanItem {
  end: number;
  direct: number;
  uncovered: Array<[number, number]>;
  parents: string[];
  depth: number;
  hasChildren: boolean;
}

function normalizeSpans(spec: Record<string, unknown>): { spans: SpanItem[]; totalDuration: number; criticalPath?: string[] } {
  const spans: SpanItem[] = [];
  if (Array.isArray(spec.spans)) {
    for (const raw of spec.spans) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as RecordRow;
      const id = text(item.id);
      const name = text(item.name);
      if (!id || !name) continue;
      spans.push({
        id,
        name,
        startMs: Math.max(0, num(item.startMs)),
        durationMs: Math.max(0, num(item.durationMs)),
        parentId: typeof item.parentId === "string" && item.parentId ? item.parentId : undefined,
        service: typeof item.service === "string" ? item.service : undefined,
        status: typeof item.status === "string" ? item.status : undefined,
        attributes: item.attributes && typeof item.attributes === "object" && !Array.isArray(item.attributes)
          ? (item.attributes as Record<string, unknown>)
          : undefined,
      });
    }
  } else if (Array.isArray(spec.rows)) {
    // v1 shape: [requestName, start, end]
    spec.rows.forEach((raw, index) => {
      if (!Array.isArray(raw) || raw.length < 3) return;
      const start = Math.max(0, num(raw[1]));
      const end = Math.max(start, num(raw[2]));
      spans.push({
        id: `span-${index}`,
        name: text(raw[0]) || `Span ${index + 1}`,
        startMs: start,
        durationMs: end - start,
      });
    });
  }
  const maxEnd = Math.max(1, ...spans.map(s => s.startMs + s.durationMs));
  const declared = typeof spec.durationMs === "number" && Number.isFinite(spec.durationMs) && spec.durationMs > 0
    ? Math.max(spec.durationMs, maxEnd)
    : maxEnd;
  const criticalPath = Array.isArray(spec.criticalPath)
    ? spec.criticalPath.filter((id): id is string => typeof id === "string")
    : undefined;
  return { spans, totalDuration: declared, criticalPath };
}

function analyzeWaterfallSpans(spans: SpanItem[]): AnalyzedSpan[] {
  const byId = new Map(spans.map(s => [s.id, s]));
  const children = new Map<string, SpanItem[]>();
  for (const s of spans) {
    if (s.parentId && byId.has(s.parentId)) {
      const group = children.get(s.parentId) ?? [];
      group.push(s);
      children.set(s.parentId, group);
    }
  }
  return spans.map(s => {
    const end = s.startMs + s.durationMs;
    let cursor = s.startMs;
    const uncovered: Array<[number, number]> = [];
    const nested = [...(children.get(s.id) ?? [])].sort((a, b) => a.startMs - b.startMs);
    for (const c of nested) {
      const begin = Math.max(s.startMs, c.startMs);
      const stop = Math.min(end, c.startMs + c.durationMs);
      if (stop <= begin) continue;
      if (begin > cursor) uncovered.push([cursor, begin]);
      cursor = Math.max(cursor, stop);
    }
    if (cursor < end) uncovered.push([cursor, end]);
    const parents: string[] = [];
    const seen = new Set<string>([s.id]);
    let p = s.parentId;
    while (p && byId.has(p) && !seen.has(p) && parents.length < 64) {
      seen.add(p);
      parents.push(p);
      p = byId.get(p)?.parentId;
    }
    return {
      ...s,
      end,
      uncovered,
      direct: uncovered.reduce((sum, [a, b]) => sum + (b - a), 0),
      parents,
      depth: parents.length,
      hasChildren: nested.length > 0,
    };
  });
}

export function NativeRequestWaterfall(props: { stateKey: string; spec: Record<string, unknown>; caption: string }) {
  const normalized = normalizeSpans(props.spec);
  const analyzed = analyzeWaterfallSpans(normalized.spans);
  const totalEnd = normalized.totalDuration;
  const containerWidth = signal(0);
  const labelColWidth = () => (compactLayout() || (containerWidth() > 0 && containerWidth() < 480) ? 115 : 185);

  const query = stateField(props.stateKey, "query", "");
  const sort = stateField(props.stateKey, "sort", "start");
  const directOnly = stateField(props.stateKey, "direct", "0");
  const criticalOnly = stateField(props.stateKey, "critical", "0");
  const zoomStr = stateField(props.stateKey, "zoom", "1");
  const startStr = stateField(props.stateKey, "start", "0");
  const selectedId = stateField(props.stateKey, "selected", analyzed[0]?.id ?? "");
  const collapsedStr = stateField(props.stateKey, "collapsed", "[]");

  const criticalSet = (() => {
    if (normalized.criticalPath && normalized.criticalPath.length > 0) return new Set(normalized.criticalPath);
    const byId = new Map(analyzed.map(r => [r.id, r]));
    let longest = 0;
    let best: string[] = [];
    for (const r of analyzed) {
      const score = r.parents.reduce((sum, id) => sum + (byId.get(id)?.direct ?? 0), r.direct);
      if (score > longest) {
        longest = score;
        best = [...r.parents, r.id];
      }
    }
    return new Set(best);
  })();

  const collapsed = computed(() => {
    try {
      const parsed = JSON.parse(collapsedStr());
      return new Set<string>(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
    } catch {
      return new Set<string>();
    }
  });

  const zoom = computed(() => Math.min(128, Math.max(1, num(zoomStr(), 1))));
  const windowWidth = computed(() => (totalEnd || 1) / zoom());
  const windowStart = computed(() => Math.max(0, Math.min(num(startStr(), 0), Math.max(0, totalEnd - windowWidth()))));

  const setRange = (nextZoom: number, nextStart: number) => {
    const z = Math.min(128, Math.max(1, nextZoom));
    const w = (totalEnd || 1) / z;
    zoomStr.set(String(z));
    startStr.set(String(Math.max(0, Math.min(nextStart, Math.max(0, totalEnd - w)))));
  };

  const visible = computed(() => {
    const q = query().trim().toLowerCase();
    const s = windowStart();
    const w = windowWidth();
    const col = collapsed();
    const list = analyzed.filter(r => {
      if (r.end < s || r.startMs > s + w) return false;
      if (r.parents.some(id => col.has(id))) return false;
      if (criticalOnly() === "1" && !criticalSet.has(r.id)) return false;
      if (q && !(r.name + " " + (r.service ?? "") + " " + (r.status ?? "")).toLowerCase().includes(q)) return false;
      return true;
    });
    const mode = sort();
    if (mode === "duration") list.sort((a, b) => b.durationMs - a.durationMs);
    else if (mode === "self") list.sort((a, b) => b.direct - a.direct);
    else list.sort((a, b) => a.startMs - b.startMs);
    return list.slice(0, 100);
  });

  const detail = computed(() => analyzed.find(r => r.id === selectedId()));

  const barColor = (span: AnalyzedSpan) => {
    const p = palette();
    if (span.status === "error") return p.danger;
    if (span.status === "warning") return p.warning;
    if (span.service) return hashColor(span.service, p.gitLanes, p.accent);
    return p.accent;
  };

  return (
    <View
      onLayout={event => {
        const next = Math.round(event.bounds.size.width);
        if (next > 0 && next !== containerWidth()) containerWidth.set(next);
      }}
      style={{ width: "100%", minWidth: 0, gap: space.sm }}
      accessibilityLabel="native-figure-request-waterfall"
    >
      <SpecialistHeader title={props.caption || text(props.spec.title)} description={text(props.spec.description)} />

      {/* Toolbar */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
        <SearchBox value={query} onChange={v => query.set(v)} placeholder="Search spans" />
        <SegmentedTabs
          value={sort()}
          options={[
            { value: "start", label: "Start" },
            { value: "duration", label: "Total" },
            { value: "self", label: "Direct" },
          ]}
          onChange={v => sort.set(v)}
        />
        <Button
          label="Direct"
          size="xs"
          variant={directOnly() === "1" ? "primary" : "ghost"}
          onPress={() => directOnly.set(directOnly() === "1" ? "0" : "1")}
        />
        {criticalSet.size > 0 ? (
          <Button
            label={normalized.criticalPath ? "Critical" : "Est. path"}
            size="xs"
            variant={criticalOnly() === "1" ? "primary" : "ghost"}
            onPress={() => criticalOnly.set(criticalOnly() === "1" ? "0" : "1")}
          />
        ) : null}
        <Button label="+" size="xs" variant="ghost" disabled={zoom() >= 128} onPress={() => setRange(zoom() * 2, windowStart() + windowWidth() / 4)} />
        <Button label="−" size="xs" variant="ghost" disabled={zoom() <= 1} onPress={() => setRange(zoom() / 2, windowStart() - windowWidth() / 2)} />
        <Text style={{ color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>
          {`${fmtMs(windowStart())} – ${fmtMs(windowStart() + windowWidth())}`}
        </Text>
      </View>

      {zoom() > 1 ? (
        <Slider
          value={windowStart()}
          min={0}
          max={Math.max(0.001, totalEnd - windowWidth())}
          step={Math.max(0.1, totalEnd / 200)}
          style={{ height: space.xl, justifyContent: "center" }}
          trackStyle={{ height: space.xl, justifyContent: "center" }}
          indicatorStyle={{ height: 4, borderRadius: radii.pill, backgroundColor: palette().surfaceTertiary }}
          rangeStyle={{ height: 4, borderRadius: radii.pill, backgroundColor: palette().accent }}
          thumbStyle={{ width: 14, height: 14, borderRadius: radii.pill, backgroundColor: palette().panelRaised, borderWidth: 1, borderColor: palette().borderStrong }}
          onChange={event => {
            if (typeof event.value === "number") setRange(zoom(), event.value);
          }}
        />
      ) : null}

      {/* Span rows */}
      <View
        style={{
          width: "100%",
          minWidth: 0,
          borderWidth: 1,
          borderColor: palette().borderSubtle,
          borderRadius: radii.md,
          overflow: "hidden",
        }}
      >
        {visible().map((span, idx) => {
          const isSelected = () => selectedId() === span.id;
          const isCollapsed = () => collapsed().has(span.id);
          const s = windowStart();
          const w = windowWidth() || 1;
          const segments: Array<[number, number]> = directOnly() === "1"
            ? span.uncovered
            : [[span.startMs, span.end]];
          return (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                paddingHorizontal: space.sm,
                paddingVertical: 6,
                borderTopWidth: idx === 0 ? 0 : 1,
                borderTopColor: palette().borderSubtle,
                backgroundColor: isSelected() ? palette().accentSoft : "transparent",
              }}
              onPress={() => selectedId.set(span.id)}
            >
              <View style={{ width: labelColWidth(), flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: Math.min(span.depth, 6) * 10 }}>
                {span.hasChildren ? (
                  <View
                    style={{ width: 16, alignItems: "center" }}
                    onPress={() => {
                      const next = new Set(collapsed());
                      if (next.has(span.id)) next.delete(span.id);
                      else next.add(span.id);
                      collapsedStr.set(JSON.stringify([...next]));
                    }}
                  >
                    <Text style={{ color: palette().textMuted, fontSize: textSize(11) }}>{isCollapsed() ? "▸" : "▾"}</Text>
                  </View>
                ) : null}
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: isSelected() ? palette().text : palette().textSecondary,
                    fontSize: textSize(12),
                    fontWeight: uiFontWeight(isSelected() ? "600" : "400"),
                    lineHeight: textLineHeight(12, 1.3),
                  }}
                >
                  {span.name}
                </Text>
              </View>

              {/* Proportional timeline track */}
              <Canvas
                style={{ flex: 1, minWidth: 80, height: 18 }}
                draw={(cx, size) => {
                  const p = palette();
                  const color = barColor(span);
                  cx.clearRect(0, 0, size.width, size.height);
                  cx.fillStyle = p.surfaceSubtle;
                  const track = new Path2D();
                  track.roundRect(0, 5, size.width, 8, 4);
                  cx.fill(track);
                  cx.fillStyle = color;
                  for (const [segStart, segEnd] of segments) {
                    const leftFrac = Math.max(0, Math.min(1, (segStart - s) / w));
                    const rightFrac = Math.max(leftFrac, Math.min(1, (segEnd - s) / w));
                    const bx = leftFrac * size.width;
                    const bw = Math.max(2, (rightFrac - leftFrac) * size.width);
                    const bar = new Path2D();
                    bar.roundRect(bx, 3, bw, 12, 3);
                    cx.fill(bar);
                  }
                }}
              />

              <Text style={{ width: 58, textAlign: "right", color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>
                {fmtMs(span.durationMs)}
              </Text>
            </View>
          );
        })}
      </View>

      {/* Selected span detail */}
      {detail() ? (
        <View
          style={{
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            borderRadius: radii.sm,
            backgroundColor: palette().surfaceSubtle,
            gap: 4,
          }}
        >
          <Text style={{ color: palette().text, fontSize: textSize(12), fontWeight: uiFontWeight("600") }}>
            {`${detail()!.name}${detail()!.service ? ` · ${detail()!.service}` : ""}${detail()!.status ? ` · ${detail()!.status}` : ""}`}
          </Text>
          <Text style={{ color: palette().textSecondary, fontSize: textSize(12), fontFamily: fontMono() }}>
            {`Start ${fmtMs(detail()!.startMs)} · End ${fmtMs(detail()!.end)} · Total ${fmtMs(detail()!.durationMs)} · Direct ${fmtMs(detail()!.direct)}`}
          </Text>
          {detail()!.attributes && Object.keys(detail()!.attributes!).length > 0 ? (
            <Text style={{ color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>
              {Object.entries(detail()!.attributes!).map(([k, v]) => `${k}=${String(v)}`).join("  ·  ")}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// --- Flame Chart --------------------------------------------------------------

interface FlameCall {
  id: string;
  frameId: string;
  name: string;
  category?: string;
  start: number;
  duration: number;
  self: number;
  depth: number;
}

interface FlameFunctionSummary {
  id: string;
  name: string;
  inclusive: number;
  self: number;
}

function analyzeFlameData(spec: Record<string, unknown>): {
  calls: FlameCall[];
  functions: FlameFunctionSummary[];
  elapsed: number;
  maxDepth: number;
} {
  const frames = new Map<string, { name: string; category?: string }>();
  const samples: Array<{ stack: string[]; durationMs: number }> = [];

  if (Array.isArray(spec.frames) && Array.isArray(spec.samples)) {
    for (const raw of spec.frames) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as RecordRow;
      const id = text(item.id);
      if (!id) continue;
      frames.set(id, { name: text(item.name) || id, category: typeof item.category === "string" ? item.category : undefined });
    }
    for (const raw of spec.samples) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as RecordRow;
      const stack = Array.isArray(item.stack) ? item.stack.map(text).filter(Boolean) : [];
      const durationMs = Math.max(0, num(item.durationMs));
      if (durationMs > 0) samples.push({ stack, durationMs });
    }
  } else if (Array.isArray(spec.rows)) {
    // v1 shape: ["caller;callee", weight]
    for (const raw of spec.rows) {
      if (!Array.isArray(raw) || raw.length < 2) continue;
      const parts = text(raw[0]).split(";").map(s => s.trim()).filter(Boolean);
      const durationMs = Math.max(0, num(raw[1]));
      if (durationMs <= 0) continue;
      for (const name of parts) {
        if (!frames.has(name)) frames.set(name, { name });
      }
      samples.push({ stack: parts, durationMs });
    }
  }

  const calls: FlameCall[] = [];
  const active: FlameCall[] = [];
  const totals = new Map<string, { inclusive: number; self: number }>();
  let elapsed = 0;

  for (const { stack, durationMs } of samples) {
    let depth = 0;
    while (depth < stack.length && active[depth]?.frameId === stack[depth]) depth++;
    active.length = depth;
    for (; depth < stack.length; depth++) {
      const frameId = stack[depth];
      const meta = frames.get(frameId) ?? { name: frameId };
      const call: FlameCall = {
        id: String(calls.length),
        frameId,
        name: meta.name,
        category: meta.category,
        start: elapsed,
        duration: 0,
        self: 0,
        depth,
      };
      active.push(call);
      calls.push(call);
    }
    for (const call of active) call.duration += durationMs;
    for (const id of new Set(stack)) {
      const total = totals.get(id) ?? { inclusive: 0, self: 0 };
      total.inclusive += durationMs;
      totals.set(id, total);
    }
    const leaf = active[active.length - 1];
    if (leaf) {
      leaf.self += durationMs;
      const t = totals.get(leaf.frameId);
      if (t) t.self += durationMs;
    }
    elapsed += durationMs;
  }

  const functions = [...totals.entries()]
    .map(([id, times]) => ({ id, name: frames.get(id)?.name ?? id, ...times }))
    .sort((a, b) => b.self - a.self);
  const maxDepth = calls.reduce((m, c) => Math.max(m, c.depth + 1), 0);
  return { calls, functions, elapsed: Math.max(elapsed, 0.001), maxDepth };
}

export function NativeFlameChart(props: { stateKey: string; spec: Record<string, unknown>; caption: string }) {
  const model = analyzeFlameData(props.spec);
  const query = stateField(props.stateKey, "query", "");
  const zoomStr = stateField(props.stateKey, "zoom", "1");
  const startStr = stateField(props.stateKey, "start", "0");
  const selectedId = stateField(props.stateKey, "selected", model.calls[0]?.id ?? "");
  const showTable = stateField(props.stateKey, "table", "0");

  const zoom = computed(() => Math.min(128, Math.max(1, num(zoomStr(), 1))));
  const windowWidth = computed(() => model.elapsed / zoom());
  const windowStart = computed(() => Math.max(0, Math.min(num(startStr(), 0), Math.max(0, model.elapsed - windowWidth()))));

  const setRange = (nextZoom: number, nextStart: number) => {
    const z = Math.min(128, Math.max(1, nextZoom));
    const w = model.elapsed / z;
    zoomStr.set(String(z));
    startStr.set(String(Math.max(0, Math.min(nextStart, Math.max(0, model.elapsed - w)))));
  };

  const visibleCalls = computed(() => {
    const q = query().trim().toLowerCase();
    const s = windowStart();
    const w = windowWidth();
    return model.calls.filter(c => {
      if (c.start + c.duration < s || c.start > s + w) return false;
      if (q && !(c.name + " " + (c.category ?? "")).toLowerCase().includes(q)) return false;
      return true;
    });
  });

  const detail = computed(() => model.calls.find(c => c.id === selectedId()));
  const rowH = 24;
  const chartHeight = Math.max(64, model.maxDepth * (rowH + 3) + 12);

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.sm }} accessibilityLabel="native-figure-flame-chart">
      <SpecialistHeader
        title={props.caption || text(props.spec.title) || text(props.spec.threadName)}
        description={text(props.spec.description)}
      />

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
        <SearchBox value={query} onChange={v => query.set(v)} placeholder="Filter frames" />
        <Button label="+" size="xs" variant="ghost" disabled={zoom() >= 128} onPress={() => setRange(zoom() * 2, windowStart() + windowWidth() / 4)} />
        <Button label="−" size="xs" variant="ghost" disabled={zoom() <= 1} onPress={() => setRange(zoom() / 2, windowStart() - windowWidth() / 2)} />
        <Button
          label={showTable() === "1" ? "Hide functions" : `Functions (${model.functions.length})`}
          size="xs"
          variant="ghost"
          onPress={() => showTable.set(showTable() === "1" ? "0" : "1")}
        />
        <Text style={{ color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>
          {`${fmtMs(windowStart())} – ${fmtMs(windowStart() + windowWidth())}`}
        </Text>
      </View>

      {/* Stacked flame levels */}
      <View
        style={{
          width: "100%",
          minWidth: 0,
          gap: 3,
          padding: space.xs,
          borderRadius: radii.md,
          borderWidth: 1,
          borderColor: palette().borderSubtle,
          backgroundColor: palette().surfaceSubtle,
        }}
      >
        <Canvas
          style={{ width: "100%", height: chartHeight }}
          draw={(cx, size) => {
            const p = palette();
            const s = windowStart();
            const w = windowWidth() || 1;
            const calls = visibleCalls();
            const sel = selectedId();
            cx.clearRect(0, 0, size.width, size.height);
            cx.font = canvasFont(11, "500");
            cx.textBaseline = "middle";
            for (const c of calls) {
              const x1 = Math.max(0, ((c.start - s) / w) * size.width);
              const x2 = Math.min(size.width, ((c.start + c.duration - s) / w) * size.width);
              const bw = Math.max(2, x2 - x1 - 1);
              const by = 4 + c.depth * (rowH + 3);
              const baseColor = hashColor(c.category ?? c.name, p.gitLanes, p.accent);
              const rect = new Path2D();
              rect.roundRect(x1, by, bw, rowH, 4);
              cx.globalAlpha = c.id === sel ? 0.95 : 0.72;
              cx.fillStyle = baseColor;
              cx.fill(rect);
              cx.globalAlpha = 1;
              if (c.id === sel) {
                cx.strokeStyle = p.text;
                cx.lineWidth = 1.5;
                cx.stroke(rect);
              }
              if (bw > 34) {
                cx.fillStyle = p.actionSolidFg;
                const maxChars = Math.max(3, Math.floor((bw - 10) / 6.5));
                const label = c.name.length > maxChars ? `${c.name.slice(0, maxChars - 1)}…` : c.name;
                cx.fillText(label, Math.round(x1 + 6), Math.round(by + rowH / 2));
              }
            }
          }}
        />
        {/* Clickable frame chips for keyboard/pointer selection */}
        <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal scrollbar={false} style={{ maxWidth: "100%" }}>
          <View style={{ flexDirection: "row", gap: space.xs }}>
            {visibleCalls().slice(0, 24).map(c => (
              <Button
                label={`${c.name} (${fmtMs(c.duration)})`}
                size="xs"
                variant={selectedId() === c.id ? "primary" : "ghost"}
                onPress={() => selectedId.set(c.id)}
              />
            ))}
          </View>
        </Scroll>
      </View>

      {detail() ? (
        <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radii.sm, backgroundColor: palette().surfaceSubtle, gap: 2 }}>
          <Text style={{ color: palette().text, fontSize: textSize(12), fontWeight: uiFontWeight("600") }}>
            {`${detail()!.name}${detail()!.category ? ` · ${detail()!.category}` : ""}`}
          </Text>
          <Text style={{ color: palette().textSecondary, fontSize: textSize(12), fontFamily: fontMono() }}>
            {`Start ${fmtMs(detail()!.start)} · Total ${fmtMs(detail()!.duration)} · Self ${fmtMs(detail()!.self)}`}
          </Text>
        </View>
      ) : null}

      {showTable() === "1" && model.functions.length > 0 ? (
        <View style={{ borderWidth: 1, borderColor: palette().borderSubtle, borderRadius: radii.md, overflow: "hidden" }}>
          <View style={{ flexDirection: "row", backgroundColor: palette().surfaceSubtle, paddingHorizontal: space.md, paddingVertical: space.xs }}>
            <Text style={{ flex: 2, color: palette().textSecondary, fontSize: textSize(12), fontWeight: uiFontWeight("600") }}>Function</Text>
            <Text style={{ flex: 1, textAlign: "right", color: palette().textSecondary, fontSize: textSize(12), fontWeight: uiFontWeight("600") }}>Total</Text>
            <Text style={{ flex: 1, textAlign: "right", color: palette().textSecondary, fontSize: textSize(12), fontWeight: uiFontWeight("600") }}>Self</Text>
          </View>
          {model.functions
            .filter(f => !query().trim() || f.name.toLowerCase().includes(query().trim().toLowerCase()))
            .map(fn => (
              <View style={{ flexDirection: "row", borderTopWidth: 1, borderTopColor: palette().borderSubtle, paddingHorizontal: space.md, paddingVertical: space.xs }}>
                <Text style={{ flex: 2, color: palette().text, fontSize: textSize(12), fontFamily: fontMono() }}>{fn.name}</Text>
                <Text style={{ flex: 1, textAlign: "right", color: palette().textSecondary, fontSize: textSize(12), fontFamily: fontMono() }}>{fmtMs(fn.inclusive)}</Text>
                <Text style={{ flex: 1, textAlign: "right", color: palette().text, fontSize: textSize(12), fontFamily: fontMono(), fontWeight: "600" }}>{fmtMs(fn.self)}</Text>
              </View>
            ))}
        </View>
      ) : null}
    </View>
  );
}

// --- Stack Trace --------------------------------------------------------------

interface StackFrame {
  id: string;
  name: string;
  file?: string;
  line?: number;
  column?: number;
  kind?: "app" | "runtime";
  async?: boolean;
  source?: { startLine: number; lines: string[] };
}

interface StackSection {
  name: string;
  message: string;
  rawStack?: string;
  frames: StackFrame[];
}

function normalizeStackTrace(spec: Record<string, unknown>): StackSection[] {
  const parseFrames = (rawFrames: unknown, prefix: string): StackFrame[] => {
    if (!Array.isArray(rawFrames)) return [];
    return rawFrames
      .filter((f): f is RecordRow => Boolean(f && typeof f === "object"))
      .map((f, index) => {
        const src = f.source && typeof f.source === "object" ? (f.source as RecordRow) : undefined;
        return {
          id: typeof f.id === "string" && f.id ? f.id : `${prefix}/${index}`,
          name: text(f.name) || "(anonymous)",
          file: typeof f.file === "string" ? f.file : undefined,
          line: typeof f.line === "number" ? f.line : undefined,
          column: typeof f.column === "number" ? f.column : undefined,
          kind: f.kind === "runtime" ? "runtime" : "app",
          async: Boolean(f.async),
          source:
            src && typeof src.startLine === "number" && Array.isArray(src.lines)
              ? { startLine: src.startLine, lines: src.lines.map(text) }
              : undefined,
        };
      });
  };

  if (spec.error && typeof spec.error === "object") {
    const err = spec.error as RecordRow;
    const sections: StackSection[] = [
      {
        name: text(err.name) || "Error",
        message: text(err.message),
        rawStack: typeof err.stack === "string" ? err.stack : undefined,
        frames: parseFrames(spec.frames, "0"),
      },
    ];
    if (Array.isArray(spec.causes)) {
      spec.causes.forEach((raw, idx) => {
        if (!raw || typeof raw !== "object") return;
        const c = raw as RecordRow;
        sections.push({
          name: text(c.name) || "Caused by",
          message: text(c.message),
          rawStack: typeof c.stack === "string" ? c.stack : undefined,
          frames: parseFrames(c.frames, String(idx + 1)),
        });
      });
    }
    return sections;
  }

  // v1 shape: rows = [[fn, file, line, source?]]
  if (Array.isArray(spec.rows)) {
    const frames: StackFrame[] = spec.rows
      .filter((r): r is unknown[] => Array.isArray(r) && r.length >= 3)
      .map((r, index) => ({
        id: `0/${index}`,
        name: text(r[0]) || "(anonymous)",
        file: text(r[1]),
        line: num(r[2], 1),
        kind: "app" as const,
        source: typeof r[3] === "string" && r[3].trim()
          ? { startLine: Math.max(1, num(r[2], 1)), lines: r[3].split("\n") }
          : undefined,
      }));
    return [{ name: text(spec.title) || "Stack trace", message: "", frames }];
  }

  return [];
}

export function NativeStackTrace(props: { stateKey: string; spec: Record<string, unknown>; caption: string }) {
  const sections = normalizeStackTrace(props.spec);
  const firstFrameId = sections[0]?.frames[0]?.id ?? "";
  const selectedFrame = stateField(props.stateKey, "frame", firstFrameId);

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.md }} accessibilityLabel="native-figure-stack-trace">
      <SpecialistHeader title={props.caption || text(props.spec.title)} description={text(props.spec.description)} />

      {sections.map((section, si) => {
        const groups: Array<{ runtime: boolean; frames: StackFrame[] }> = [];
        for (const frame of section.frames) {
          const isRuntime = frame.kind === "runtime";
          if (!groups.length || !isRuntime || !groups[groups.length - 1].runtime || frame.async) {
            groups.push({ runtime: isRuntime, frames: [] });
          }
          groups[groups.length - 1].frames.push(frame);
        }

        return (
          <View
            style={{
              width: "100%",
              minWidth: 0,
              borderRadius: radii.md,
              borderWidth: 1,
              borderColor: palette().borderSubtle,
              overflow: "hidden",
            }}
          >
            {/* Error banner */}
            <View
              style={{
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                backgroundColor: palette().surfaceSubtle,
                gap: 2,
              }}
            >
              <Text style={{ color: palette().danger, fontSize: textSize(13), fontWeight: "600", fontFamily: fontMono() }}>
                {section.message ? `${section.name}: ${section.message}` : section.name}
              </Text>
            </View>

            {section.frames.length === 0 && section.rawStack ? (
              <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal scrollbar={false} style={{ padding: space.md }}>
                <Text style={{ color: palette().textSecondary, fontSize: textSize(12), fontFamily: fontMono(), lineHeight: textLineHeight(12, 1.5) }}>
                  {section.rawStack}
                </Text>
              </Scroll>
            ) : null}

            {groups.map((group, gi) => {
              const expanded = stateField(props.stateKey, `runtime-${si}-${gi}`, "0");
              const renderFrames = () => (
                <View>
                  {group.frames.map(frame => {
                    const isSelected = () => selectedFrame() === frame.id;
                    const location = [frame.file, frame.line !== undefined ? String(frame.line) : undefined, frame.column !== undefined ? String(frame.column) : undefined]
                      .filter(Boolean)
                      .join(":");
                    return (
                      <View style={{ borderTopWidth: 1, borderTopColor: palette().borderSubtle }}>
                        {frame.async ? (
                          <View style={{ paddingHorizontal: space.md, paddingTop: 4 }}>
                            <Text style={{ color: palette().textMuted, fontSize: textSize(10), fontFamily: fontMono() }}>async boundary</Text>
                          </View>
                        ) : null}
                        <View
                          style={{
                            flexDirection: "row",
                            flexWrap: "wrap",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: space.sm,
                            paddingHorizontal: space.md,
                            paddingVertical: space.xs + 2,
                            backgroundColor: isSelected() ? palette().accentSoft : "transparent",
                          }}
                          onPress={() => selectedFrame.set(frame.id)}
                        >
                          <Text
                            style={{
                              color: isSelected() ? palette().text : palette().textSecondary,
                              fontSize: textSize(12),
                              fontWeight: isSelected() ? "600" : "500",
                              fontFamily: fontMono(),
                            }}
                          >
                            {frame.name}
                          </Text>
                          {location ? (
                            <Text style={{ color: palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>
                              {location}
                            </Text>
                          ) : null}
                        </View>
                        {isSelected() && frame.source ? (
                          <Scroll
                            wheelLineHeight={desktopWheelLineHeight()}
                            horizontal
                            scrollbar={false}
                            style={{
                              maxWidth: "100%",
                              backgroundColor: palette().surfaceSubtle,
                              borderTopWidth: 1,
                              borderTopColor: palette().borderSubtle,
                            }}
                            contentStyle={{ minWidth: "100%" }}
                          >
                            <View
                              style={{
                                minWidth: "100%",
                                paddingHorizontal: space.md,
                                paddingVertical: space.sm,
                                gap: 2,
                              }}
                            >
                              {frame.source.lines.map((lineText, idx) => {
                                const lineNo = frame.source!.startLine + idx;
                                const isCurrent = frame.line === lineNo;
                                return (
                                  <View
                                    style={{
                                      flexDirection: "row",
                                      gap: space.sm,
                                      paddingHorizontal: space.xs,
                                      paddingVertical: 1,
                                      borderRadius: radii.xs,
                                      backgroundColor: isCurrent ? palette().accentSoft : "transparent",
                                    }}
                                  >
                                    <Text style={{ width: 34, textAlign: "right", color: isCurrent ? palette().accent : palette().textMuted, fontSize: textSize(11), fontFamily: fontMono() }}>
                                      {String(lineNo)}
                                    </Text>
                                    <Text style={{ color: isCurrent ? palette().text : palette().textSecondary, fontSize: textSize(11), fontFamily: fontMono() }}>
                                      {lineText}
                                    </Text>
                                  </View>
                                );
                              })}
                            </View>
                          </Scroll>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              );

              if (!group.runtime) return renderFrames();
              return (
                <View style={{ borderTopWidth: 1, borderTopColor: palette().borderSubtle }}>
                  <View style={{ paddingHorizontal: space.md, paddingVertical: space.xs }}>
                    <Button
                      label={`${expanded() === "1" ? "▾" : "▸"} Runtime frames (${group.frames.length})`}
                      size="xs"
                      variant="ghost"
                      onPress={() => expanded.set(expanded() === "1" ? "0" : "1")}
                    />
                  </View>
                  {expanded() === "1" ? renderFrames() : null}
                </View>
              );
            })}
          </View>
        );
      })}
    </View>
  );
}

// --- Simulation (parameter slider + KPI readouts + mini curve) ----------------

export function NativeSimulation(props: {
  stateKey: string;
  spec: Record<string, unknown>;
  caption: string;
  onFollowUp: FollowUp;
}) {
  const columns = Array.isArray(props.spec.columns) ? props.spec.columns.map(text) : [];
  const rawRows: RecordRow[] = Array.isArray(props.spec.rows)
    ? props.spec.rows.map(row => {
        if (Array.isArray(row)) {
          return Object.fromEntries(columns.map((c, i) => [c || `c${i}`, row[i]]));
        }
        return row && typeof row === "object" ? (row as RecordRow) : {};
      })
    : [];

  const filterColumn = typeof props.spec.filterColumn === "string" ? props.spec.filterColumn : undefined;
  const filterValues = filterColumn
    ? [...new Set(rawRows.map(r => text(r[filterColumn])).filter(Boolean))]
    : [];
  const activeFilter = stateField(props.stateKey, "filter", filterValues[0] ?? "");

  const rows = computed(() =>
    filterColumn && activeFilter()
      ? rawRows.filter(r => text(r[filterColumn]) === activeFilter())
      : rawRows,
  );

  const activeColumns = columns.filter(c => c !== filterColumn);
  const paramKey = activeColumns[0] ?? Object.keys(rawRows[0] ?? {})[0] ?? "param";
  const outputKeys = (activeColumns.length > 1 ? activeColumns.slice(1) : Object.keys(rawRows[0] ?? {}).filter(k => k !== paramKey && k !== filterColumn));
  const indexStr = stateField(props.stateKey, "index", "0");
  const currentIndex = computed(() => Math.min(Math.max(0, Math.round(num(indexStr(), 0))), Math.max(0, rows().length - 1)));
  const currentRow = computed(() => rows()[currentIndex()] ?? {});
  const followUp = text(props.spec.followUp);

  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.sm }} accessibilityLabel="native-figure-simulation">
      <SpecialistHeader title={props.caption || text(props.spec.title)} description={text(props.spec.description)} />

      {filterValues.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          {filterValues.map(val => (
            <Button
              label={val}
              size="xs"
              variant={activeFilter() === val ? "primary" : "ghost"}
              onPress={() => {
                activeFilter.set(val);
                indexStr.set("0");
              }}
            />
          ))}
        </View>
      ) : null}

      {/* Parameter slider */}
      {rows().length > 1 ? (
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <Text style={{ color: palette().textSecondary, fontSize: textSize(12), fontWeight: uiFontWeight("500") }}>{paramKey}</Text>
            <Text style={{ color: palette().accent, fontSize: textSize(13), fontWeight: "600", fontFamily: fontMono() }}>
              {text(currentRow()[paramKey])}
            </Text>
          </View>
          <Slider
            value={currentIndex()}
            min={0}
            max={Math.max(1, rows().length - 1)}
            step={1}
            style={{ height: compactLayout() ? layout.touchTarget : space.xl, justifyContent: "center" }}
            trackStyle={{ height: compactLayout() ? layout.touchTarget : space.xl, justifyContent: "center" }}
            indicatorStyle={{ height: 4, borderRadius: radii.pill, backgroundColor: palette().surfaceTertiary }}
            rangeStyle={{ height: 4, borderRadius: radii.pill, backgroundColor: palette().accent }}
            thumbStyle={{ width: 16, height: 16, borderRadius: radii.pill, backgroundColor: palette().panelRaised, borderWidth: 1, borderColor: palette().borderStrong }}
            onChange={event => {
              if (typeof event.value === "number") indexStr.set(String(Math.round(event.value)));
            }}
          />
        </View>
      ) : null}

      {/* KPI readouts */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {outputKeys.map((key, idx) => {
          const val = currentRow()[key];
          const formatted = typeof val === "number" ? formatAxisTick(val) : text(val);
          return (
            <View
              style={{
                flex: 1,
                minWidth: 130,
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                borderRadius: radii.md,
                borderWidth: 1,
                borderColor: palette().borderSubtle,
                backgroundColor: palette().surfaceSubtle,
                gap: 2,
              }}
            >
              <Text style={{ color: palette().textMuted, fontSize: textSize(11) }}>{key}</Text>
              <Text style={{ color: palette().gitLanes[idx % palette().gitLanes.length], fontSize: textSize(18), fontWeight: "700", fontFamily: fontMono() }}>
                {formatted}
              </Text>
            </View>
          );
        })}
      </View>

      {/* Curve preview with active point highlight */}
      {rows().length > 1 && outputKeys.length > 0 ? (
        <Canvas
          style={{ width: "100%", height: 156 }}
          draw={(cx, size) => {
            const p = palette();
            const list = rows();
            const active = currentIndex();
            const left = 48;
            const right = 16;
            const top = 12;
            const bottom = 22;
            const width = Math.max(1, size.width - left - right);
            const height = Math.max(1, size.height - top - bottom);
            const values = list.flatMap(r => outputKeys.map(k => num(r[k])));
            const scale = niceAxisScale(Math.min(0, ...values), Math.max(1, ...values), 4);
            const y = (v: number) => top + height - ((v - scale.min) / (scale.max - scale.min || 1)) * height;

            cx.clearRect(0, 0, size.width, size.height);
            cx.font = canvasFont(11);
            for (const tick of scale.ticks) {
              const py = y(tick);
              cx.strokeStyle = p.borderSubtle;
              cx.lineWidth = 1;
              cx.beginPath();
              cx.moveTo(left, py);
              cx.lineTo(left + width, py);
              cx.stroke();
              cx.fillStyle = p.textMuted;
              cx.textAlign = "right";
              cx.fillText(formatAxisTick(tick), Math.round(left - 8), Math.round(py + 4));
            }
            cx.textAlign = "left";

            // Active vertical guide
            const activeX = left + (active / Math.max(1, list.length - 1)) * width;
            cx.strokeStyle = p.borderStrong;
            cx.lineWidth = 1;
            cx.beginPath();
            cx.moveTo(activeX, top);
            cx.lineTo(activeX, top + height);
            cx.stroke();

            outputKeys.forEach((key, sIdx) => {
              const color = p.gitLanes[sIdx % p.gitLanes.length];
              cx.strokeStyle = color;
              cx.lineWidth = 2;
              cx.beginPath();
              list.forEach((row, i) => {
                const px = left + (i / Math.max(1, list.length - 1)) * width;
                const py = y(num(row[key]));
                if (i === 0) cx.moveTo(px, py);
                else cx.lineTo(px, py);
              });
              cx.stroke();

              const ay = y(num(list[active]?.[key]));
              cx.fillStyle = p.canvas;
              cx.beginPath();
              cx.arc(activeX, ay, 4.5, 0, Math.PI * 2);
              cx.fill();
              cx.strokeStyle = color;
              cx.lineWidth = 2;
              cx.stroke();
            });
          }}
        />
      ) : null}

      {followUp ? (
        <View style={{ alignSelf: "flex-start" }}>
          <Button
            label={followUp}
            size="sm"
            variant="ghost"
            onPress={() => props.onFollowUp(`${followUp}\nSelected values: ${JSON.stringify(currentRow())}`)}
          />
        </View>
      ) : null}
    </View>
  );
}

import { Canvas, computed, signal, Text, View } from "nsh";
import { Collapsible } from "nsh/base";
import { numberFormatterAtLocale } from "../../../shared/i18n/formatNumber";
import { createFigureWidgetReader } from "../figureReaderStore";
import { currentLocale, tr } from "../i18n";
import { palette, radii, space, textStyle, uiFontWeight } from "../theme";
import { analyzeSamples, analyzeSpans } from "../visualize/figureSchema";
import { ChoiceCheckbox } from "./ChoiceIndicator";
import { DataTable } from "./DataTable";
import { figurePaint } from "./figurePaint";
import type { FigureWidget } from "./figurePreviewDocument";
import { SelectDropdown } from "./overlays";
import { Button, focusRingStyle, IconButton, resolveTooltip, TextField } from "./primitives";
import { RangeSlider } from "./RangeSlider";

type TimingKind = "request-waterfall" | "flame-chart";
type Timing = FigureWidget<TimingKind>["data"];
type SortKey = "start" | "duration" | "self";
type Interval = readonly [number, number];

interface TimelineRow {
  id: string;
  name: string;
  start: number;
  duration: number;
  self: number;
  depth: number;
  context?: string;
  parents?: readonly string[];
  uncovered?: readonly Interval[];
  attributes?: Record<string, string | number | boolean>;
  hasChildren?: boolean;
}

interface TimelineModel {
  rows: TimelineRow[];
  end: number;
  critical: ReadonlySet<string>;
  functions?: { id: string; name: string; inclusive: number; self: number }[];
}

const pageSize = 100;
const maxZoom = 128;

function timelineModel(data: Timing): TimelineModel {
  if (data.kind === "flame-chart") {
    const { calls, totals, elapsed } = analyzeSamples(data);
    const frames = new Map(data.frames.map(frame => [frame.id, frame]));
    return {
      rows: calls.map(call => ({
        id: String(call.id), name: frames.get(call.frameId)!.name, start: call.start,
        duration: call.duration, self: call.self, context: frames.get(call.frameId)?.category, depth: call.depth,
      })),
      end: elapsed,
      critical: new Set(),
      functions: [...totals].map(([id, times]) => ({ id, name: frames.get(id)!.name, ...times })).sort((a, b) => b.self - a.self),
    };
  }
  const spans = analyzeSpans(data);
  const byId = new Map(spans.map(span => [span.id, span]));
  let end = 0;
  let longest = 0;
  let path: string[] = [];
  const rows = spans.map(span => {
    const parents: string[] = [];
    for (let parent = span.parentId; parent; parent = byId.get(parent)?.parentId) parents.push(parent);
    end = Math.max(end, span.end);
    if (!data.criticalPath) {
      // The estimated path links parents to children by direct time.
      const score = parents.reduce((total, parent) => total + (byId.get(parent)?.direct ?? 0), span.direct);
      if (score > longest) { longest = score; path = [...parents, span.id]; }
    }
    return {
      id: span.id, name: span.name, start: span.startMs, duration: span.durationMs, self: span.direct,
      depth: parents.length, parents, uncovered: span.uncovered, hasChildren: span.hasChildren,
      context: [span.service, span.status].filter(Boolean).join(" · "), attributes: span.attributes,
    };
  });
  return { rows, end: data.durationMs ?? end, critical: new Set(data.criticalPath ?? path) };
}

function readCollapsed(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  try {
    const value: unknown = JSON.parse(raw);
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
  } catch { return new Set(); }
}

function segment(a: number, b: number, start: number, width: number) {
  return [Math.max(0, (a - start) / width), Math.min(1, (b - start) / width)] as const;
}

function TimelineTrack(props: { row: TimelineRow; start: number; width: number; direct: boolean }) {
  return (
    <Canvas accessibilityElementsHidden style={{ flex: 2, flexBasis: 0, minWidth: 64, height: space.md, backgroundColor: palette().border }}
      draw={(context, size) => {
        const intervals = props.direct ? props.row.uncovered ?? [] : [[props.row.start, props.row.start + props.row.duration]];
        context.fillStyle = figurePaint().accent;
        for (const [a, b] of intervals) {
          const [left, right] = segment(a, b, props.start, props.width);
          if (right > left || (!props.direct && right === left)) {
            context.fillRect(left * size.width, 0, Math.max(1, (right - left) * size.width), size.height);
          }
        }
      }} />
  );
}

export function FigureTimeline(props: {
  figure: FigureWidget<"request-waterfall"> | FigureWidget<"flame-chart">;
  showCaption: boolean;
}) {
  const reader = createFigureWidgetReader(props.figure.readerKey, props.figure.initial);
  const model = computed(() => timelineModel(props.figure.data));
  const number = computed(() => numberFormatterAtLocale(currentLocale()));
  const fmt = (value: number) => number()(value, { maximumFractionDigits: 3 });
  const ms = (value: number) => `${fmt(value)} ms`;
  const collapsed = computed(() => readCollapsed(reader.state().collapsed));
  const flame = () => props.figure.data.kind === "flame-chart";
  const query = () => (reader.state().query ?? "").toLowerCase();
  const zoom = () => Math.min(maxZoom, Math.max(1, Number(reader.state().zoom) || 1));
  const width = () => (model().end || 1) / zoom();
  const maxStart = () => Math.max(0, model().end - width());
  const dragStart = signal<number>();
  const start = () => Math.max(0, Math.min(maxStart(), dragStart() ?? (Number(reader.state().start) || 0)));
  const showFunctions = signal(false);
  const criticalLabel = () => {
    const data = props.figure.data;
    return tr(data.kind === "request-waterfall" && data.criticalPath ? "chat.figures.widget.critical" : "chat.figures.widget.estimatedPath");
  };

  function range(scale: number, offset: number) {
    dragStart.set(undefined);
    reader.update({ zoom: String(scale), start: String(Math.max(0, Math.min(offset, model().end - (model().end || 1) / scale))), page: "0" });
  }

  function toggleBranch(id: string) {
    const ids = new Set(collapsed());
    if (!ids.delete(id)) ids.add(id);
    reader.update({ collapsed: JSON.stringify([...ids]), page: "0" });
  }

  const visible = computed(() => {
    const result = model().rows.filter(row =>
      row.start + row.duration >= start() && row.start <= start() + width() &&
      !row.parents?.some(parent => collapsed().has(parent)) &&
      `${row.name} ${row.context ?? ""}`.toLowerCase().includes(query()) &&
      (reader.state().critical !== "1" || model().critical.has(row.id)));
    if (!flame()) {
      const sort = reader.state().sort;
      result.sort((a, b) => sort === "self" ? b.self - a.self : sort === "duration" ? b.duration - a.duration : a.start - b.start);
    }
    return result;
  });
  const pages = () => Math.ceil(visible().length / pageSize);
  const page = () => dragStart() === undefined
    ? Math.max(0, Math.min(Math.trunc(Number(reader.state().page) || 0), pages() - 1)) : 0;
  const pageRows = computed(() => visible().slice(page() * pageSize, (page() + 1) * pageSize));
  const depthRows = computed(() => {
    const levels: TimelineRow[][] = [];
    for (const item of pageRows()) {
      while (levels.length <= item.depth) levels.push([]);
      levels[item.depth].push(item);
    }
    return levels;
  });
  const detail = computed(() => model().rows.find(row => row.id === reader.state().selected));
  const rowControl = () => ({
    paddingHorizontal: space.sm, paddingVertical: space.xs, borderWidth: 1, borderRadius: radii.sm,
    flexDirection: "row" as const, alignItems: "center" as const, gap: space.xs, cursor: "pointer" as const,
  });
  const option = (label: () => string, id: "direct" | "critical") => (
    <ChoiceCheckbox checked={reader.state()[id] === "1"} accessibilityLabel={label()} style={{ gap: space.xs }}
      onChange={checked => reader.update(id === "critical" ? { critical: checked ? "1" : "0", page: "0" } : { direct: checked ? "1" : "0" })}>
      <Text style={textStyle("body")}>{label()}</Text>
    </ChoiceCheckbox>
  );
  const sortOptions = () => [
    { value: "start" as const, label: tr("chat.figures.start") },
    { value: "duration" as const, label: tr("chat.figures.widget.total") },
    { value: "self" as const, label: tr("chat.figures.widget.direct") },
  ];
  const sortValue = (): SortKey => reader.state().sort === "duration" ? "duration" : reader.state().sort === "self" ? "self" : "start";

  return (
    <View testID={flame() ? "native-figure-flame" : "native-figure-waterfall"}
      style={{alignSelf: "stretch", minWidth: 0, backgroundColor: figurePaint().canvas, borderRadius: radii.md, gap: space.md, padding: space.sm }}>
      <If when={props.showCaption}><Text style={{ ...textStyle("body"), fontWeight: uiFontWeight("600") }}>{props.figure.title}</Text></If>
      <If when={props.figure.data.description}>{description => <Text style={textStyle("body")}>{description()}</Text>}</If>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <Text style={textStyle("body")}>{tr("common.search")}</Text>
          <TextField value={reader.state().query ?? ""} accessibilityLabel={tr("common.search")} size="sm"
            onChange={query => reader.update({ query, page: "0" })} style={{ width: 164, flexShrink: 1 }} />
        </View>
        <If when={!flame()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Text style={textStyle("body")}>{tr("chat.figures.widget.sort")}</Text>
            <SelectDropdown size="sm" minWidth={104} value={sortValue()} options={sortOptions()}
              accessibilityLabel={tr("chat.figures.widget.sort")} onChange={sort => reader.update({ sort, page: "0" })} />
          </View>
          {option(() => tr("chat.figures.widget.direct"), "direct")}
        </If>
        <If when={model().critical.size > 0}>{option(criticalLabel, "critical")}</If>
        <IconButton icon="plus" size="standard" variant="outline" disabled={zoom() >= maxZoom}
          accessibilityLabel={tr("chat.figures.widget.zoomIn")} onPress={() => range(zoom() * 2, start() + width() / 4)} />
        <IconButton icon="minus" size="standard" variant="outline" disabled={zoom() <= 1}
          accessibilityLabel={tr("chat.figures.widget.zoomOut")} onPress={() => range(zoom() / 2, start() - width() / 2)} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ width: 132 }}>
            <Text style={textStyle("body")}>{tr("chat.figures.widget.range")}</Text>
            <RangeSlider accessibilityLabel={tr("chat.figures.widget.range")} min={0} max={maxStart()} value={start()}
              style={{ marginHorizontal: 7, height: 16 }} color={figurePaint().info} onChange={dragStart.set}
              onCommit={offset => range(zoom(), offset)} />
          </View>
          <Text style={textStyle("body", { tabular: true })}>{ms(start())}–{ms(start() + width())}</Text>
        </View>
      </View>
      <If when={flame()} else={
        <View style={{ gap: space.chip }}>
          <Each of={pageRows()} key={row => row.id}>
            {row => (
              <View style={{ flexDirection: "row", gap: space.xs, alignItems: "center" }}>
                <If when={row().hasChildren}>
                  <IconButton icon={collapsed().has(row().id) ? "chevron-right" : "chevron-down"}
                    variant="outline" size="xs" accessibilityLabel={row().name} expanded={!collapsed().has(row().id)}
                    onPress={() => toggleBranch(row().id)} />
                </If>
                <View role="button" accessibilityLabel={`${row().name} · ${ms(row().duration)}`}
                  accessibilityState={{ pressed: reader.state().selected === row().id }}
                  tooltip={resolveTooltip(`${row().name} · ${ms(row().duration)}`)} onPress={() => reader.update({ selected: row().id })}
                  focusVisibleStyle={focusRingStyle()} style={{
                    ...rowControl(), flex: 1, minWidth: 0,
                    borderColor: reader.state().selected === row().id ? figurePaint().accent : palette().border,
                    backgroundColor: figurePaint().canvas,
                  }}>
                  <Text style={{ ...textStyle("body"), flex: 1, flexBasis: 0, minWidth: 48, paddingLeft: Math.min(row().depth, 8) * 5 }}>{row().name}</Text>
                  <TimelineTrack row={row()} start={start()} width={width()} direct={reader.state().direct === "1"} />
                </View>
              </View>
            )}
          </Each>
        </View>
      }>
        <If when={props.figure.data.kind === "flame-chart" ? props.figure.data.threadName : undefined}>
          {name => <Text style={{ ...textStyle("body"), fontWeight: uiFontWeight("600") }}>{name()}</Text>}
        </If>
        <View style={{ gap: space.hair }} accessibilityLabel={tr("chat.figures.widget.functions")}>
          <Each of={depthRows()} key={(_, index) => index}>
            {rows => (
              <View style={{ height: 28 }}>
                <Each of={rows()} key={row => row.id}>
                  {row => {
                    const range = () => segment(row().start, row().start + row().duration, start(), width());
                    return (
                      <If when={range()[1] > range()[0]}>
                        <View role="button" accessibilityLabel={`${row().name} · ${ms(row().duration)}`}
                          accessibilityState={{ pressed: reader.state().selected === row().id }}
                          tooltip={resolveTooltip(`${row().name} · ${ms(row().duration)}`)} onPress={() => reader.update({ selected: row().id })}
                          focusVisibleStyle={focusRingStyle()} style={{
                            ...rowControl(), position: "absolute", left: `${range()[0] * 100}%`,
                            width: `${(range()[1] - range()[0]) * 100}%`, height: "100%", overflow: "hidden", justifyContent: "center",
                            borderColor: figurePaint().accent,
                            backgroundColor: figurePaint().canvas,
                          }}>
                          <Text style={{ ...textStyle("body"), numberOfLines: 1, textOverflow: "ellipsis" }}>{row().name}</Text>
                        </View>
                      </If>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={pages() > 1}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button size="sm" variant="outline" label={tr("chat.figures.widget.previous")} disabled={page() === 0}
            onPress={() => reader.update({ page: String(page() - 1) })} />
          <Text style={textStyle("body", { tabular: true })}>{fmt(page() + 1)} / {fmt(pages())}</Text>
          <Button size="sm" variant="outline" label={tr("chat.figures.widget.next")} disabled={page() + 1 >= pages()}
            onPress={() => reader.update({ page: String(page() + 1) })} />
        </View>
      </If>
      <If when={detail()}>
        {row => (
          <Text testID="figure-timeline-detail" accessibilityLiveRegion="polite"
            style={{ ...textStyle("body"), userSelect: "text" }}>
            {[row().name, `${tr("chat.figures.start")} ${ms(row().start)}`, `${tr("chat.figures.end")} ${ms(row().start + row().duration)}`,
              `${tr("chat.figures.widget.total")} ${ms(row().duration)}`,
              `${tr("chat.figures.widget.direct")} ${ms(row().self)}${row().context ? ` ${row().context}` : ""}`,
              ...Object.entries(row().attributes ?? {}).map(([key, value]) => `${key} = ${value}`)].join(" · ")}
          </Text>
        )}
      </If>
      <If when={model().functions}>
        {functions => (
          <Collapsible open={showFunctions()} style={{ gap: space.xs }} content={
            <If when={showFunctions()}>
              <DataTable columns={[tr("chat.figures.widget.functions"), tr("chat.figures.widget.total"), tr("chat.figures.widget.direct")]}
                rows={functions().filter(item => item.name.toLowerCase().includes(query())).map(item => [item.name, ms(item.inclusive), ms(item.self)])} />
            </If>
          }>
            <View role="button" accessibilityState={{ expanded: showFunctions() }}
              accessibilityLabel={tr("chat.figures.widget.functions")} focusVisibleStyle={focusRingStyle()}
              style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: space.xs, cursor: "pointer" }}
              onPress={() => showFunctions.update(value => !value)}>
              <Text accessibilityElementsHidden style={textStyle("smallBody")}>{showFunctions() ? "▾" : "▸"}</Text>
              <Text style={textStyle("body")}>{tr("chat.figures.widget.functions")}</Text>
            </View>
          </Collapsible>
        )}
      </If>
      <If when={reader.failed()}><Text accessibilityLiveRegion="polite" style={textStyle("body")}>{tr("chat.figures.saveFailed")}</Text></If>
    </View>
  );
}

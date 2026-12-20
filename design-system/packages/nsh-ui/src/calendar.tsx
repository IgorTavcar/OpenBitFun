import { computed, signal, Text, View, type JSX, type ViewProps } from "nsh";
import { Cell, Plot } from "nsh/base/plot";
import { focusPaint, sizeToken, space, TextLabel, textRecipe, token, useAppearance } from "./appearance";
import { ScrollArea } from "./content";
import { resolveTooltipElement } from "./tooltipBubble";

export function CalendarGrid(props: Pick<ViewProps, "accessibilityLiveRegion" | "style"> & {
  columns?: number; minColumnWidth?: number; children?: JSX.Element;
}) {
  const tracks = () => props.minColumnWidth
    ? `repeat(auto-fit, minmax(${props.minColumnWidth}px, 1fr))`
    : `repeat(${props.columns ?? 7}, minmax(0, 1fr))`;
  return <View accessibilityLiveRegion={props.accessibilityLiveRegion}
    style={[{ display: "grid", gridTemplateColumns: tracks(), minWidth: 0 }, props.style]}>
    {props.children}
  </View>;
}

export function CalendarCell(props: Pick<ViewProps, "style" | "hoverStyle" | "activeStyle" | "focusVisibleStyle" |
  "onPress" | "tooltip" | "hitSlop" | "testID"> & {
  label?: string; selected?: boolean; pressed?: boolean; children?: JSX.Element;
  date?: { value: string; placeholder: string };
  agenda?: { time: string; title: string; description?: string; past?: boolean };
}) {
  const textSize = (key: "sm" | "md") => {
    const size = sizeToken(`type.label.${key}.fontSize`);
    return useAppearance().scaleText?.(size) ?? size;
  };
  const agendaFrame = (): ViewProps["style"] => ({
    flexDirection: "row", alignItems: "stretch", justifyContent: "flex-start",
    gap: space(3), paddingHorizontal: space(3), paddingVertical: space(2),
    borderRadius: sizeToken("radius.sm"),
    backgroundColor: token("color.surface.subtle"), opacity: props.agenda?.past ? 0.65 : 1,
  });
  const dateFrame = (): ViewProps["style"] => ({
    alignSelf: "flex-start", minHeight: 28, paddingHorizontal: space(3),
    borderWidth: sizeToken("border.width.default"), borderColor: token("color.border.default"),
    borderRadius: sizeToken("radius.sm"),
  });
  return <View role={props.onPress ? "button" : undefined} accessibilityLabel={props.label} testID={props.testID}
    accessibilityState={{ selected: props.selected, pressed: props.pressed }} tooltip={resolveTooltipElement(props.tooltip)} hitSlop={props.hitSlop}
    onPress={props.onPress} focusVisibleStyle={props.focusVisibleStyle ?? (props.onPress ? focusPaint(-1) : undefined)}
    hoverStyle={props.hoverStyle} activeStyle={props.activeStyle}
    style={[{ minWidth: 0, alignItems: "center", justifyContent: "center", borderRadius: sizeToken("radius.md"),
      borderCurve: "continuous", gap: space(1), cursor: props.onPress ? "pointer" : undefined,
      userSelect: props.onPress ? "none" : undefined, borderColor: token("color.border.strong"),
    }, props.agenda ? agendaFrame() : props.date ? dateFrame() : undefined, props.style]}>
    <If when={props.date}>{date =>
      <TextLabel size={textSize("sm")} tone={date().value ? "default" : "muted"} style={{ fontVariant: ["tabular-nums"] }}>
        {date().value || date().placeholder}
      </TextLabel>
    }</If>
    <If when={props.agenda}>{event => <>
      <TextLabel size={textSize("sm")} lineHeight={Math.round(textSize("sm") * 1.4)} tone="muted"
        style={{ minWidth: 96, fontVariant: ["tabular-nums"] }}>{event().time}</TextLabel>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <TextLabel size={textSize("md")} lineHeight={Math.round(textSize("md") * 1.4)} weight="600">{event().title}</TextLabel>
        <If when={event().description}>{description =>
          <TextLabel size={textSize("sm")} lineHeight={Math.round(textSize("sm") * 1.4)} tone="secondary">{description()}</TextLabel>
        }</If>
      </View>
    </>}</If>
    {props.children}
  </View>;
}

const calendarRows = Array.from({ length: 7 }, (_, index) => String(index));
const heatmapLevels = ["0", "1", "2", "3", "4"];
const compactPadding = 0.22;
const calendarAxisStyle = () => ({ ...textRecipe("type.meta"), color: token("color.content.muted") });
const heatmapCorner = (compact?: boolean) => sizeToken(compact ? "radius.xs" : "radius.pill");

export type CalendarHeatmapCell = { week: number; weekday: number; level: number };

export function CalendarHeatmap<T extends CalendarHeatmapCell>(props: {
  label: string;
  weekCount: number;
  cells: readonly T[];
  weekdays: readonly string[];
  months?: readonly { week: number; label: string }[];
  colors: readonly string[];
  compact?: boolean;
  onHoverCell?: (cell: T | null) => void;
}) {
  const width = signal(0);
  const rowPitch = () => space(6) + space(1);
  const cellSize = () => space(4);
  // Fit a compact calendar to its container. Both axes use the same band
  // pitch, including the partial last band, so day cells stay square.
  const compactPitch = () => (width() || space(12) * 8) / (weekCount() - compactPadding);
  const compactHeight = () => compactPitch() * (calendarRows.length - compactPadding);
  const chartHeight = () => props.compact ? compactHeight() : (calendarRows.length - 1) * rowPitch() + cellSize();
  const headerHeight = () => props.months?.length ? space(6) : 0;
  const weekCount = () => Math.max(1, props.weekCount);
  const weekPitch = () => props.compact ? compactPitch() : width() ? Math.min(rowPitch(), Math.max(cellSize(), width() / weekCount())) : rowPitch();
  const cellWidth = () => Math.min(cellSize(), weekPitch() - sizeToken("border.width.default") * 2);
  const chartWidth = () => props.compact
    ? width() || space(12) * 8
    : (weekCount() - 1) * weekPitch() + cellWidth();
  const monthLabels = computed(() => {
    const labels = props.months ?? [];
    const labelWidth = space(8);
    const right = Math.max(0, chartWidth() - labelWidth);
    const positioned = labels.map(month => ({ ...month, left: Math.min(month.week * weekPitch(), right) }));
    return positioned.filter((month, index) => {
      const next = positioned[index + 1];
      return !next || next.left - month.left >= labelWidth;
    });
  });
  const columns = computed(() => Array.from({ length: weekCount() }, (_, index) => String(index)));
  const cells = computed(() => props.cells.map(cell => ({
    cell, week: String(cell.week), weekday: String(cell.weekday), level: String(cell.level),
  })));
  return <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space(2) }}>
    <View style={{ width: rowPitch(), height: chartHeight(), marginTop: headerHeight(), flexShrink: 0, justifyContent: "space-between" }}>
      <Each of={props.weekdays} key="index">{label =>
        <View style={{ flex: 1, justifyContent: "center" }}><Text style={calendarAxisStyle()}>{label()}</Text></View>
      }</Each>
    </View>
    <ScrollArea orientation="horizontal" smoothWheel onLayout={event => width.set(event.bounds.size.width)} style={{ flex: 1 }}>
      <View style={{ width: chartWidth() }}>
        <If when={headerHeight() > 0}>
          <View style={{ height: headerHeight(), position: "relative" }}>
            <Each of={monthLabels()} key={month => month.week}>{month =>
              <Text style={{ ...calendarAxisStyle(), position: "absolute", left: month().left, top: 0, numberOfLines: 1 }}>
                {month().label}
              </Text>
            }</Each>
          </View>
        </If>
        <Plot data={cells()} accessibilityLabel={props.label} style={{ width: chartWidth(), height: chartHeight() }}
          xScale={{ type: "band", domain: columns(), paddingInner: props.compact ? compactPadding : 1 - cellWidth() / weekPitch(), paddingOuter: 0 }}
          yScale={{ type: "band", domain: calendarRows, paddingInner: props.compact ? compactPadding : 1 - cellSize() / rowPitch(), paddingOuter: 0 }}
          colorScale={{ type: "ordinal", domain: heatmapLevels, range: [...props.colors] }}
          onHoverChange={event => props.onHoverCell?.(event.index === null ? null : cells()[event.index]?.cell ?? null)}>
          <Cell x="week" y="weekday" color="level" cornerRadii={heatmapCorner(props.compact)}
            hoverCellStyle={{ borderWidth: 1.5, borderColor: token("color.content.primary"), borderRadius: sizeToken("radius.xs") }} />
        </Plot>
      </View>
    </ScrollArea>
  </View>;
}

export function CalendarHeatmapLegend(props: { colors: readonly string[]; start: string; end: string; compact?: boolean }) {
  return <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space(1) }}>
    <Text style={calendarAxisStyle()}>{props.start}</Text>
    <Each of={props.colors} key="index">{color =>
      <View style={{ width: 10, height: 10, borderRadius: heatmapCorner(props.compact), backgroundColor: color() }} />
    }</Each>
    <Text style={calendarAxisStyle()}>{props.end}</Text>
  </View>;
}

import { computed, List, Scroll, Text, View } from "nsh";
import { numberFormatterAtLocale } from "../../../shared/i18n/formatNumber";
import { createFigureWidgetReader } from "../figureReaderStore";
import { currentLocale, tr } from "../i18n";
import { layout, palette, radii, space, textStyle, uiFontWeight } from "../theme";
import { figurePaint } from "./figurePaint";
import type { FigureWidget } from "./figurePreviewDocument";
import { focusRingStyle } from "./primitives";
import { desktopWheelLineHeight } from "./motion";

type TraceData = FigureWidget<"stack-trace">["data"];
type TraceFrame = TraceData["frames"][number];
type FrameRow = { kind: "frame"; key: string; id: string; frame: TraceFrame; ordinal: number };
type TraceRow =
  | { kind: "error"; key: string; name: string; message: string; original?: string }
  | { kind: "runtime"; key: string; count: number; open: boolean }
  | FrameRow;

function visibleTraceRows(data: TraceData, state: Record<string, string>): TraceRow[] {
  const rows: TraceRow[] = [];
  const stacks = [{ ...data.error, frames: data.frames }, ...data.causes];
  stacks.forEach((stack, stackIndex) => {
    rows.push({
      kind: "error", key: `error/${stackIndex}`, name: stack.name, message: stack.message,
      original: stack.frames.length === 0 ? stack.stack : undefined,
    });
    let groupIndex = -1;
    for (let start = 0; start < stack.frames.length;) {
      const runtime = stack.frames[start].kind === "runtime";
      let end = start + 1;
      while (runtime && end < stack.frames.length) {
        const next = stack.frames[end];
        if (next.kind !== "runtime" || next.async) break;
        end++;
      }
      const key = `group/${stackIndex}/${++groupIndex}`;
      const open = !runtime || state[key] === "1";
      if (runtime) rows.push({ kind: "runtime", key, count: end - start, open });
      if (open) {
        for (let index = start; index < end; index++) {
          const frame = stack.frames[index];
          const position = `${stackIndex}/${index}`;
          rows.push({ kind: "frame", key: `frame/${position}`, id: frame.id ?? position, ordinal: index - start + 1, frame });
        }
      }
      start = end;
    }
  });
  return rows;
}

function TraceSource(props: { source: NonNullable<TraceFrame["source"]>; activeLine?: number }) {
  const number = computed(() => numberFormatterAtLocale(currentLocale()));
  return (
    <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal scrollbar={true} style={{ alignSelf: "stretch" }}
      contentStyle={{ paddingVertical: space.xs }}>
      <View style={{ minWidth: 0, flexShrink: 0 }}>
        <Each of={props.source.lines} key={(_, index) => index}>
          {(line, index) => (
            <Text style={{
              ...textStyle("mono"),
              fontWeight: props.source.startLine + index() === props.activeLine ? "600" : "400",
              numberOfLines: 1,
              userSelect: "text",
            }}>
              {number()(props.source.startLine + index(), { useGrouping: false })}{"  "}{line()}
            </Text>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

export function FigureTrace(props: { figure: FigureWidget<"stack-trace">; showCaption: boolean }) {
  const reader = createFigureWidgetReader(props.figure.readerKey, props.figure.initial);
  const rows = computed(() => visibleTraceRows(props.figure.data, reader.state()));
  const number = computed(() => numberFormatterAtLocale(currentLocale()));
  const chrome = () => ({
    paddingHorizontal: space.sm, paddingVertical: space.xs, borderWidth: 1,
    borderRadius: radii.sm, alignSelf: "flex-start" as const,
  });

  return (
    <List<TraceRow> wheelLineHeight={desktopWheelLineHeight()} testID="native-figure-trace" each={rows()} keyExtractor={row => row.key}
      estimatedItemSize={layout.touchTarget}
      style={{
        height: Math.min(layout.touchTarget * 12, layout.touchTarget * (rows().length + 3)),
        alignSelf: "stretch", backgroundColor: figurePaint().canvas, borderRadius: radii.md,
      }}
      contentStyle={{ padding: space.sm }} header={
        <View style={{ gap: space.sm }}>
          <If when={props.showCaption}><Text style={{ ...textStyle("body"), fontWeight: uiFontWeight("600") }}>{props.figure.title}</Text></If>
          <If when={props.figure.data.description}>
            {description => <Text style={textStyle("body")}>{description()}</Text>}
          </If>
        </View>
      } footer={
        <If when={reader.failed()}>
          <Text accessibilityLiveRegion="polite" style={textStyle("body")}>{tr("chat.figures.saveFailed")}</Text>
        </If>
      }>
      {row => {
        const error = () => { const item = row(); return item.kind === "error" ? item : undefined; };
        const group = () => { const item = row(); return item.kind === "runtime" ? item : undefined; };
        const entry = () => { const item = row(); return item.kind === "frame" ? item : undefined; };
        return (
          <View style={{ paddingTop: space.xs, gap: space.xs }}>
            <If when={error()}>
              {item => (
                <View style={{ gap: space.xs }}>
                  <Text style={{ ...textStyle("body"), fontWeight: uiFontWeight("600"), userSelect: "text" }}>{item().name} · {item().message}</Text>
                  <If when={item().original}>
                    {raw => <Text style={{ ...textStyle("mono"), userSelect: "text" }}>{raw()}</Text>}
                  </If>
                </View>
              )}
            </If>
            <If when={group()}>
              {item => (
                <View role="button" accessibilityState={{ expanded: item().open }}
                  onPress={() => reader.update({ [item().key]: item().open ? "0" : "1" })}
                  style={{ ...chrome(), borderColor: palette().border }} focusVisibleStyle={focusRingStyle()}>
                  <Text style={textStyle("body")}>{tr("chat.figures.widget.runtimeFrames")} ({number()(item().count)})</Text>
                </View>
              )}
            </If>
            <If when={entry()}>
              {item => {
                const selected = () => reader.state().frame === item().id;
                const label = () => [item().frame.name, item().frame.file, item().frame.line, item().frame.column]
                  .filter(value => value !== undefined).join(" · ");
                return (
                  <View style={{ marginLeft: space.lg, gap: space.xs }}>
                    <If when={item().frame.async}><Text style={textStyle("caption")}>{tr("chat.figures.widget.asyncBoundary")}</Text></If>
                    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                      <Text style={{ ...textStyle("body", { tabular: true }), flexShrink: 0, paddingTop: space.xs }}>
                        {number()(item().ordinal)}.
                      </Text>
                      <View role="button" accessibilityLabel={label()} accessibilityState={{ pressed: selected() }}
                        onPress={() => reader.update({ frame: item().id })}
                        style={{ ...chrome(), minWidth: 0, flexShrink: 1,
                          borderColor: selected() ? figurePaint().accent : palette().border, backgroundColor: figurePaint().canvas }}
                        focusVisibleStyle={focusRingStyle()}>
                        <Text style={textStyle("body")}>{label()}</Text>
                      </View>
                    </View>
                    <If when={selected() ? item().frame.source : undefined}>
                      {source => <View style={{ marginLeft: space.lg }}>
                        <TraceSource source={source()} activeLine={item().frame.line} />
                      </View>}
                    </If>
                  </View>
                );
              }}
            </If>
          </View>
        );
      }}
    </List>
  );
}

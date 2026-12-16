import { computed, Scroll, Text, View } from "nsh";
import { dateFormatterAtLocale } from "../../../shared/i18n/formatDate";
import { createFigureWidgetReader } from "../figureReaderStore";
import { currentLocale, tr } from "../i18n";
import { componentAppearance, palette, radii, space, textStyle, uiFontWeight } from "../theme";
import { DesignSystemProvider } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { CalendarCell, CalendarGrid } from "../../../../design-system/packages/nsh-ui/src/calendar";
import { calendarDateKey, calendarDayAt, calendarPeriod, calendarViews as views, moveCalendarPeriod,
  type CalendarView } from "../../../../design-system/packages/nsh-ui/src/calendarPeriod";
import { figurePaint } from "./figurePaint";
import type { FigureWidget } from "./figurePreviewDocument";
import { SelectDropdown } from "./overlays";
import { focusRingStyle, IconButton } from "./primitives";
import { desktopWheelLineHeight } from "./motion";

type CalendarData = FigureWidget<"calendar">["data"];
type FigureEvent = CalendarData["events"][number];
interface AgendaEntry {
  event: FigureEvent;
  index: number;
  begin: number;
  end: number;
  lane: number;
}

// These dimensions describe the calendar's time scale and day columns.
const AGENDA_HEIGHT = 320;
const DAY_MIN_WIDTH = 128;
const EVENT_MIN_HEIGHT = 18;

function minutes(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function currentView(value: string, fallback: CalendarView): CalendarView {
  return views.find(view => view === value) ?? fallback;
}

function eventLabel(event: FigureEvent) {
  return `${event.title} · ${event.start}–${event.end}`;
}

export function FigureCalendar(props: { figure: FigureWidget<"calendar">; showCaption: boolean }) {
  const { state: selection, failed: saveFailed, update } = createFigureWidgetReader(props.figure.readerKey, props.figure.initial);

  const data = () => props.figure.data;
  const view = () => currentView(selection().view, data().view);
  const timed = () => view() !== "month";
  const period = computed(() => calendarPeriod(selection().date, data().date, view(), currentLocale() === "en-US"));
  const formatDate = computed(() => dateFormatterAtLocale(currentLocale()));
  const from = () => minutes(data().start);
  const to = () => minutes(data().end);
  const percent = (minute: number) => (minute - from()) / (to() - from()) * 100;
  const selected = () => selection().event ? data().events[Number(selection().event)] : undefined;

  function move(step: number) {
    update({ date: moveCalendarPeriod(period(), view(), step), event: "" });
  }

  const days = computed(() => {
    const { start, days } = period();
    const dates = Array.from({ length: days }, (_, offset) => calendarDayAt(start, offset));
    const byDate = new Map(dates.map(date => [calendarDateKey(date), { date, items: [] as AgendaEntry[] }]));
    data().events.forEach((event, index) => {
      const day = byDate.get(event.date ?? data().date);
      const begin = Math.max(from(), minutes(event.start));
      const end = Math.min(to(), minutes(event.end));
      if (day && (!timed() || begin < end)) day.items.push({ event, index, begin, end, lane: 0 });
    });
    return Array.from(byDate, ([key, day]) => {
      const stops: number[] = [];
      day.items.sort((left, right) => left.event.start.localeCompare(right.event.start));
      for (const item of day.items) {
        const free = stops.findIndex(end => end <= item.begin);
        item.lane = free < 0 ? stops.length : free;
        stops[item.lane] = item.end;
      }
      return { ...day, key, lanes: stops.length };
    });
  });

  const timeNow = () => {
    const time = data().now;
    return time && minutes(time) >= from() && minutes(time) < to() ? time : undefined;
  };

  return (
    <DesignSystemProvider appearance={componentAppearance()}>
    <Scroll wheelLineHeight={desktopWheelLineHeight()} testID="native-figure-calendar" smoothWheel scrollbar={true}
      style={{ flex: 1, minHeight: 0, alignSelf: "stretch", borderRadius: radii.md, backgroundColor: figurePaint().canvas }}
      contentStyle={{ gap: space.md, padding: space.sm }}>
      <If when={props.showCaption}>
        <Text style={{ ...textStyle("body"), fontWeight: uiFontWeight("600") }}>{props.figure.title}</Text>
      </If>
      <If when={data().description}>
        {description => <Text style={textStyle("body")}>{description()}</Text>}
      </If>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <IconButton testID="figure-calendar-previous" icon="chevron-left" size="standard" variant="outline"
          accessibilityLabel={tr("chat.figures.widget.previous")} onPress={() => move(-1)} />
        <SelectDropdown testID="figure-calendar-view" size="sm" value={view()} minWidth={84} maxWidth={138}
          accessibilityLabel={tr("chat.figures.widget.view")}
          options={views.map(value => ({ value, label: tr(`chat.figures.widget.${value}`) }))}
          onChange={value => update({ view: value, event: "" })} />
        <IconButton testID="figure-calendar-next" icon="chevron-right" size="standard" variant="outline"
          accessibilityLabel={tr("chat.figures.widget.next")} onPress={() => move(1)} />
        <If when={data().timeZone}>
          {zone => <Text style={textStyle("label")}>{zone()}</Text>}
        </If>
      </View>
      <CalendarGrid accessibilityLiveRegion="polite" minColumnWidth={DAY_MIN_WIDTH} style={{ gap: space.sm }}>
        <Each of={days()} key={day => day.key}>
          {day => (
            <View testID={`figure-calendar-day-${day().key}`} style={{ minWidth: 0 }}>
              <Text style={{ ...textStyle("label"), fontWeight: uiFontWeight("600") }}>
                {formatDate()(day().date, { month: "short", day: "numeric", weekday: "short" })}
              </Text>
              <View style={{
                position: "relative", minWidth: 0, height: timed() ? AGENDA_HEIGHT : undefined,
                borderLeftWidth: timed() ? 1 : 0, borderColor: palette().border,
              }}>
                <If when={timed() && day().key === data().date ? timeNow() : undefined}>
                  {now => (
                    <Text style={{
                      ...textStyle("micro"), position: "absolute", top: `${percent(minutes(now()))}%`,
                      left: 0, pointerEvents: "none",
                    }}>{tr("chat.figures.widget.now")} {now()}</Text>
                  )}
                </If>
                <Each of={day().items} key={item => item.index}>
                  {item => {
                    const label = () => eventLabel(item().event);
                    const detail = () => [label(), item().event.detail].filter(Boolean).join(" · ");
                    const pressed = () => selection().event === String(item().index);
                    const past = () => Boolean(data().now && day().key === data().date && item().event.end <= data().now!);
                    return (
                      <CalendarCell testID={`figure-calendar-event-${item().index}`} tooltip={detail()}
                        label={detail()} pressed={pressed()}
                        onPress={() => update({ event: String(item().index) })}
                        focusVisibleStyle={focusRingStyle()}
                        style={{
                          position: timed() ? "absolute" : "relative",
                          top: timed() ? `${percent(item().begin)}%` : undefined,
                          left: timed() ? `${item().lane / day().lanes * 100}%` : undefined,
                          width: timed() ? `${100 / day().lanes}%` : undefined,
                          height: timed() ? `${percent(item().end) - percent(item().begin)}%` : undefined,
                          minHeight: EVENT_MIN_HEIGHT, paddingHorizontal: space.sm, paddingVertical: space.xs,
                          flexShrink: 0, alignItems: "stretch", justifyContent: "center", overflow: "hidden",
                          borderWidth: 1, borderColor: pressed() ? figurePaint().accent : palette().border,
                          borderRadius: radii.sm, backgroundColor: figurePaint().canvas, cursor: "pointer",
                        }}>
                        <Text style={{
                          ...textStyle("body", { color: past() ? palette().textSecondary : palette().text }),
                          numberOfLines: 1, textOverflow: "ellipsis",
                        }}>
                          {label()}{item().event.video ? " ▷" : ""}
                        </Text>
                      </CalendarCell>
                    );
                  }}
                </Each>
              </View>
            </View>
          )}
        </Each>
      </CalendarGrid>
      <If when={days().every(day => day.items.length === 0) && data().emptyLabel}>
        {empty => <Text style={textStyle("body")}>{empty()}</Text>}
      </If>
      <If when={selected()}>
        {event => (
          <Text testID="figure-calendar-selection" accessibilityLiveRegion="polite"
            style={textStyle("body", { color: palette().textMuted })}>
            {[eventLabel(event()), event().detail].filter(Boolean).join(" · ")}
          </Text>
        )}
      </If>
      <If when={saveFailed()}>
        <Text accessibilityLiveRegion="polite" style={textStyle("body")}>{tr("chat.figures.saveFailed")}</Text>
      </If>
    </Scroll>
    </DesignSystemProvider>
  );
}

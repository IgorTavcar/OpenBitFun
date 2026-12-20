/// <reference lib="dom" />

import { calendarDateKey, calendarDayAt, calendarPeriod, calendarViews, moveCalendarPeriod, type CalendarView } from "./calendarPeriod";

/** Renders inside the isolated HTML document, including its existing filters. */
export function renderBrowserCalendar(document: Document, props: {
  events: readonly { start: string; end: string; title: string }[];
  labels: Readonly<Record<CalendarView | "previous" | "next" | "view", string>>;
  formatDate: (date: Date) => string;
}): HTMLElement {
  const root = document.createElement("div");
  root.className = "obf-calendar";
  const firstEvent = props.events[0];
  if (!firstEvent) return root;
  const initialDate = firstEvent.start.slice(0, 10);
  let anchor = initialDate;
  let view: CalendarView = "day";
  const events = props.events.map(event => ({
    begin: Date.parse(event.start), end: Date.parse(event.end),
    label: `${event.title} · ${event.start.slice(11)}–${event.end.slice(11)}`,
  }));

  const controls = document.createElement("div");
  controls.className = "obf-calendar__controls";
  const label = document.createElement("label");
  const select = document.createElement("select");
  for (const option of calendarViews) {
    const item = document.createElement("option");
    item.value = option;
    item.textContent = props.labels[option];
    select.append(item);
  }
  select.addEventListener("change", () => {
    view = calendarViews[select.selectedIndex] ?? "day";
    draw();
  });
  label.append(props.labels.view + " ", select);
  controls.append(navigationButton("‹", props.labels.previous, -1), label, navigationButton("›", props.labels.next, 1));
  const days = document.createElement("div");
  days.className = "obf-calendar__days";
  days.setAttribute("aria-live", "polite");
  root.append(controls, days);
  draw();
  return root;

  function navigationButton(text: string, name: string, step: number) {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", name);
    button.textContent = text;
    button.addEventListener("click", () => {
      anchor = moveCalendarPeriod(calendarPeriod(anchor, initialDate, view), view, step);
      draw();
    });
    return button;
  }

  function draw() {
    const period = calendarPeriod(anchor, initialDate, view);
    const columns = document.createDocumentFragment();
    for (let offset = 0; offset < period.days; offset++) {
      const date = calendarDayAt(period.start, offset);
      date.setHours(0, 0, 0, 0);
      const next = calendarDayAt(date, 1);
      const column = document.createElement("section");
      column.dataset.date = calendarDateKey(date);
      const heading = document.createElement("strong");
      heading.textContent = props.formatDate(date);
      column.append(heading);
      for (const event of events) {
        if (event.begin >= next.getTime() || event.end <= date.getTime()) continue;
        const item = document.createElement("p");
        item.textContent = event.label;
        column.append(item);
      }
      columns.append(column);
    }
    days.replaceChildren(columns);
  }
}

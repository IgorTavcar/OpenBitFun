export const calendarViews = ["day", "week", "month"] as const;
export type CalendarView = (typeof calendarViews)[number];

export function calendarDateKey(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function calendarDayAt(date: Date, offset: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + offset);
  return next;
}

export function calendarPeriod(
  value: string, fallback: string, view: CalendarView, weekStartsOnSunday = false,
): { start: Date; days: number } {
  const base = new Date(value + "T12:00");
  const start = /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(base.getTime()) && calendarDateKey(base) === value
    ? base : new Date(fallback + "T12:00");
  if (view === "week") start.setDate(start.getDate() - ((start.getDay() + (weekStartsOnSunday ? 0 : 6)) % 7));
  if (view !== "month") return { start, days: view === "day" ? 1 : 7 };
  start.setDate(1);
  const end = new Date(start);
  end.setMonth(start.getMonth() + 1, 0);
  return { start, days: end.getDate() };
}

export function moveCalendarPeriod(period: { start: Date; days: number }, view: CalendarView, by: number): string {
  const next = calendarDayAt(period.start, view === "month" ? 0 : by * period.days);
  if (view === "month") next.setMonth(next.getMonth() + by);
  return calendarDateKey(next);
}

import { computed } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { CalendarHeatmap } from "../../../../design-system/packages/nsh-ui/src/calendar";
import { monthShortLabel, weekdayShortLabels } from "../format";
import { componentAppearance, palette } from "../theme";
import type { UsageActivityCell, UsageActivityView } from "../usageActivity";

export function usageCalendarColors(compact?: boolean): string[] {
  const p = palette();
  // The hover token can be brighter than the accent in dark themes.
  // Use a single hue so the legend always increases towards the busiest day.
  const shade = (percent: number) => `color-mix(in srgb, ${p.accent} ${percent}%, transparent)`;
  return [compact ? p.heatmapZero : p.border, shade(26), shade(48), shade(72), p.accent];
}

/** Displays the date grid supplied by the host. */
export function UsageCalendar(props: {
  activity: UsageActivityView;
  label: string;
  compact?: boolean;
  onHoverDay?: (day: UsageActivityCell | null) => void;
}) {
  const weekdays = () => weekdayShortLabels(true, !props.compact).map((label, index) =>
    index % 2 || (props.compact && index === 6) ? "" : label);
  const cells = computed(() => props.activity.days.flatMap((day, index) => day.inRange ? [{
    day, week: Math.floor(index / 7), weekday: index % 7, level: day.level,
  }] : []));
  const months = () => props.activity.monthHeaders.map(month => ({
    week: month.weekIndex, label: monthShortLabel(month.monthIndex),
  }));
  return <UiTheme.Provider value={componentAppearance()}>
    <CalendarHeatmap label={props.label} compact={props.compact} weekCount={props.activity.weekCount}
      weekdays={weekdays()} months={months()} cells={cells()} colors={usageCalendarColors(props.compact)}
      onHoverCell={cell => props.onHoverDay?.(cell?.day ?? null)} />
  </UiTheme.Provider>;
}

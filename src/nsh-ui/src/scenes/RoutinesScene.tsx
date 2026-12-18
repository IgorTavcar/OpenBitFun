import { TabGroup } from "../ui/TabGroup";
import { cleanup, computed, createMotion, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { listSessions, type SessionSummary } from "../api";
import { fleetWorkspaceByKey } from "../fleetStore";
import {
  formatCount,
  formatDate,
  formatDuration,
  formatMonthYear,
  formatPlural,
  formatTimestamp,
  weekdayShortLabels,
} from "../format";
import { localizeHostError, tr } from "../i18n";
import {
  activeRoutineCount,
  agendaStatus,
  calendarCells,
  calendarDate,
  calendarMonth,
  calendarYear,
  closeRoutineEditor,
  confirmDeleteRoutine,
  dateKeyOf,
  dueNext24Hours,
  editorOpen,
  ensureCronHostReady,
  filteredRoutines,
  formatScheduleSummary,
  jumpCalendarToday,
  loadRoutines,
  openCreateRoutineDraft,
  openEditRoutineDraft,
  partialCalendar,
  draftSchedulePreview,
  routineIssueText,
  routineDraft,
  routineFilter,
  routineFormError,
  routines,
  routinesBusy,
  routinesError,
  routineTargetLabel,
  saveRoutineDraft,
  selectCalendarDay,
  selectedCalendarDay,
  selectedDayOccurrences,
  stepCalendarMonth,
  subscribeRoutinesChanged,
  toggleRoutineEnabled,
  updateRoutineDraft,
  type CronJobRecord,
  type CronSchedule,
  type CronWorkspaceRef,
  type RoutineFilter,
  type RoutineReportPolicy,
  type RoutineScheduleKind,
} from "../routinesStore";
import { activeWorkspaceId, deviceContext, sessions, workspaces } from "../state";
import { isAssistantWorkspace } from "../shared/workspaceUtils";
import {
  compactLayout,
  componentAppearance,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  textStyle,
  touchSlop,
  uiFontWeight,
} from "../theme";
import { DesignSystemProvider } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { CalendarCell, CalendarGrid as LibraryCalendarGrid } from "../../../../design-system/packages/nsh-ui/src/calendar";
import {
  DevicePageHeader,
  LibraryActionButton,
  LibraryFilterBar,
  LibraryInsetDivider,
  LibraryModalDivider,
  LibraryModalField,
  LibraryModalToggleRow,
  LibraryPresetChip,
  LibraryRefreshButton,
  LibrarySectionCount,
  LibraryToolbar,
  libraryBodyStyle,
  libraryTouchStyle,
} from "./LibraryChrome";
// wave24-replica: the account's routines that run on another device.
import {
  loadAccountRecords,
  routineRunsOnLabel,
  routinesElsewhere,
  type AccountRoutineElsewhere,
} from "../accountRecordsStore";
import { Icon } from "../ui/icons";
import { CaptionDragStrip } from "../ui/titleBar";
import { StateMark, stateColor, type MarkState } from "../ui/fleet";
import {
  isHeadlessMotionSync,
  MOTION_DURATION,
  MOTION_LINEAR,
  motionReduced,
  paintTransition,
  pressTransition,
  Spinner,
  tactileActiveStyle,
  desktopWheelLineHeight,
} from "../ui/motion";
import {
  GallerySkeleton,
  InsetGroup,
  InsetRow,
  MoreMenu,
  STUDIO_TOUCH_MIN,
  StudioBody,
  StudioEmpty,
  StudioSection,
  studioCompact,
  trackStudioWidth,
} from "../ui/studio";
import {
  FloatingNotice,
  ModalDialog,
  SelectDropdown,
  type DropdownMenuItem,
  type SelectDropdownOption,
} from "../ui/overlays";
import {
  Button,
  focusRingStyle,
  IconButton,
  InlineBanner,
  InputBox,
  SearchField,
  SegmentedTabs,
  ToggleSwitch,
  configRowInset,
  TooltipBubble,
  type SegmentedTabOption,
} from "../ui/primitives";

function agentOptions(isAssistant = false): ReadonlyArray<SelectDropdownOption<string>> {
  if (isAssistant) {
    return [{ value: "Claw", label: "Claw" }];
  }
  return [
    { value: "Standard", label: tr("agents.modeStandard"), description: tr("agents.modeStandardDesc") },
    { value: "Minimal", label: tr("agents.modeMinimal"), description: tr("agents.modeMinimalDesc") },
    { value: "Ultimate", label: tr("agents.modeUltimate"), description: tr("agents.modeUltimateDesc") },
    { value: "Creative", label: tr("agents.modeCreative"), description: tr("agents.modeCreativeDesc") },
  ];
}

function policyOptions(): ReadonlyArray<SelectDropdownOption<RoutineReportPolicy>> {
  return [
    { value: "inherit", label: tr("routines.deliveryInherit") },
    { value: "always", label: tr("routines.deliveryAlways") },
    { value: "conditional", label: tr("routines.deliveryConditional") },
  ];
}

function scheduleKindSegmentOptions(): ReadonlyArray<SegmentedTabOption<RoutineScheduleKind>> {
  return [
    { value: "every", label: tr("routines.scheduleShortInterval"), accessibilityLabel: "routine-schedule-kind-every" },
    { value: "cron", label: tr("routines.scheduleShortCron"), accessibilityLabel: "routine-schedule-kind-cron" },
    { value: "at", label: tr("routines.scheduleShortAt"), accessibilityLabel: "routine-schedule-kind-at" },
  ];
}

const EVERY_PRESET_MINUTES: ReadonlyArray<number> = [15, 30, 60, 360, 1440];

function cronPresets(): ReadonlyArray<{ label: string; expr: string }> {
  return [
    { label: tr("routines.presetWeekdays9"), expr: "0 9 * * 1-5" },
    { label: tr("routines.presetDaily8"), expr: "0 8 * * *" },
    { label: tr("routines.presetHourly"), expr: "0 * * * *" },
    { label: tr("routines.presetMon9"), expr: "0 9 * * 1" },
  ];
}

const filterTabOptions = computed<ReadonlyArray<SegmentedTabOption<RoutineFilter>>>((): ReadonlyArray<SegmentedTabOption<RoutineFilter>> => [
  { value: "all", label: tr("common.all"), accessibilityLabel: "routines-filter-all" },
  { value: "active", label: tr("common.enabled"), accessibilityLabel: "routines-filter-active" },
  { value: "paused", label: tr("common.paused"), accessibilityLabel: "routines-filter-paused" },
]);

const workspaceSelectOptions = computed<ReadonlyArray<SelectDropdownOption<string>>>(() =>
  workspaces().map(ws => ({
    value: ws.id,
    label: ws.name || ws.rootPath,
    description: ws.rootPath,
    accessibilityLabel: `routine-workspace-option-${ws.id}`,
  })),
);

function runMarkState(status: string | null | undefined): MarkState {
  if (status === "error") return "failed";
  if (status === "running") return "working";
  if (status === "queued") return "queued";
  return "idle";
}

function runStatusLabel(status: string | null | undefined): string {
  if (status === "ok") return tr("routines.statusSucceeded");
  if (status === "error") return tr("common.failed");
  if (status === "running") return tr("common.running");
  if (status === "queued") return tr("routines.statusQueued");
  if (status === "cancelled") return tr("common.cancelled");
  return status || tr("routines.statusIdle");
}

/**
 * The editor's schedule line. Validity and run times come from the host's
 * scheduler (`preview_cron_occurrences`); only an empty field is told apart here.
 */
function schedulePreviewLine(kind: RoutineScheduleKind): { valid: boolean; text: string } {
  const draft = routineDraft();
  if (kind === "every" && !draft.everyMinutes.trim()) return { valid: false, text: tr("routines.everyEmptyHint") };
  if (kind === "cron" && !draft.cronExpr.trim()) return { valid: false, text: tr("routines.cronEmptyHint") };
  if (kind === "at" && !draft.atIso.trim()) return { valid: false, text: tr("routines.atEmptyHint") };
  const preview = draftSchedulePreview();
  if (preview.state === "unavailable") return { valid: false, text: tr("routines.previewNeedsHostUpdate") };
  if (preview.state === "idle" || preview.state === "loading") {
    return { valid: true, text: tr("routines.previewChecking") };
  }
  if (preview.state === "invalid") {
    return { valid: false, text: routineIssueText(preview.issueCode, localizeHostError(preview.issueMessage)) };
  }
  const runs = preview.occurrences;
  if (kind === "at") {
    return runs.length > 0
      ? { valid: true, text: tr("routines.runsOnceAt", { time: formatTimestamp(runs[0]) }) }
      : { valid: true, text: tr("routines.previewNoRuns") };
  }
  const head =
    kind === "every"
      ? tr("routines.schedulePreview", {
          summary: formatScheduleSummary({ kind: "every", everyMs: Math.round(Number(draft.everyMinutes.trim()) * 60_000) }),
        })
      : draft.cronTz.trim()
        ? tr("routines.cronValidWithTz", { expr: draft.cronExpr.trim(), tz: draft.cronTz.trim() })
        : tr("routines.cronValidHostTz", { expr: draft.cronExpr.trim() });
  if (runs.length === 0) return { valid: true, text: head };
  return {
    valid: true,
    text: `${head} ${tr("routines.previewNextRuns", { times: runs.map(ms => formatTimestamp(ms)).join(", ") })}`,
  };
}

// --- Presentation-only state (no business logic): a name filter over the host's list, and
// how many rows of a long projection are drawn. ---

/** Free-text filter over the routine names and prompts already loaded. */
const routineQuery = signal("");
const AGENDA_ROW_CAP = 5;
const SIDE_CALENDAR_MIN_WIDTH = 1040;

const visibleRoutines = computed<CronJobRecord[]>(() => {
  const list = filteredRoutines();
  const query = routineQuery().trim().toLowerCase();
  if (!query) return list;
  return list.filter(
    job =>
      job.name.toLowerCase().includes(query) ||
      (job.payload.text ?? "").toLowerCase().includes(query),
  );
});

function routineMarkState(job: CronJobRecord): MarkState {
  if (!job.enabled) return "idle";
  return runMarkState(job.state.lastRunStatus);
}

/** One quiet meta line: next run, last outcome, last finish. */
function routineMetaLine(job: CronJobRecord): string {
  const parts: string[] = [];
  if (job.enabled && job.state.nextRunAtMs) {
    parts.push(tr("routines.nextRun", { time: formatTimestamp(job.state.nextRunAtMs ?? undefined) }));
  }
  if (job.state.lastRunStatus) parts.push(runStatusLabel(job.state.lastRunStatus));
  if (job.state.lastRunFinishedAtMs) {
    parts.push(
      tr("routines.lastFinished", { time: formatTimestamp(job.state.lastRunFinishedAtMs ?? undefined) }),
    );
  }
  return parts.join(" · ");
}

function routineMenuItems(job: CronJobRecord, workspace?: CronWorkspaceRef): DropdownMenuItem[] {
  return [
    {
      id: "edit",
      label: tr("routines.editRoutine"),
      icon: "edit",
      accessibilityLabel: `routine-edit-${job.id}`,
      onSelect: () => openEditRoutineDraft(job, workspace),
    },
    {
      id: "toggle",
      label: job.enabled ? tr("routines.pauseRoutine") : tr("routines.resumeRoutine"),
      icon: job.enabled ? "pause" : "play",
      accessibilityLabel: `routine-menu-toggle-${job.id}`,
      onSelect: () => void toggleRoutineEnabled(job),
    },
    { id: "sep", label: "", separator: true },
    {
      id: "delete",
      label: tr("routines.deleteRoutine"),
      icon: "trash",
      danger: true,
      confirmDelete: true,
      confirmAccessibilityLabel: `routine-delete-confirm-${job.id}`,
      accessibilityLabel: `routine-delete-${job.id}`,
      onSelect: () => void confirmDeleteRoutine(job.id),
    },
  ];
}

/** A run time in a list row's leading column (13 px, tabular, secondary). */
function TimeLabel(props: { label: string; wide?: boolean }) {
  return (
    <Text
      style={{
        minWidth: props.wide ? 72 : 48,
        flexShrink: 0,
        color: palette().textSecondary,
        fontSize: textSize(13),
        fontVariant: ["tabular-nums"],
        lineHeight: textLineHeight(13, 1.35),
      }}
    >
      {props.label}
    </Text>
  );
}

/**
 * A schedule as words ("Every 30m", "Once: …"). A cron schedule has no words
 * from the host, so its expression is shown as it is, in mono, with no label.
 */
function scheduleText(schedule: CronSchedule): string {
  if (schedule.kind === "cron") return [schedule.expr, schedule.tz].filter(Boolean).join(" · ");
  return formatScheduleSummary(schedule);
}

function ScheduleText(props: { schedule: CronSchedule }) {
  return (
    <Text
      style={{
        ...(props.schedule.kind === "cron" ? textStyle("mono", { color: palette().textMuted }) : textStyle("caption", { tabular: true })),
        flexShrink: 0,
        maxWidth: "60%",
        numberOfLines: 1,
        textOverflow: "ellipsis",
      }}
    >
      {scheduleText(props.schedule)}
    </Text>
  );
}

/**
 * One routine in the inset grouped list. The text area opens the editor; the
 * switch and the "…" menu sit beside it (siblings, never nested presses).
 */
function RoutineRow(props: {
  job: () => CronJobRecord;
  first: boolean;
  workspace?: CronWorkspaceRef;
  targetLabel?: (job: CronJobRecord) => string;
}) {
  return (
    <View
      style={{
        position: "relative",
        minWidth: 0,
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
    >
      <If when={!props.first}>
        <LibraryInsetDivider inset={compactLayout() ? 32 : 40} />
      </If>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: compactLayout() ? space.xs : space.md,
          minHeight: compactLayout() ? layout.touchTarget : STUDIO_TOUCH_MIN,
          paddingLeft: compactLayout() ? space.md : space.lg,
          paddingRight: configRowInset(compactLayout()),
          paddingVertical: space.sm,
          minWidth: 0,
        }}
      >
        <View
          style={{
            height: textLineHeight(14, 1.35),
            alignSelf: "flex-start",
            justifyContent: "center",
          }}
        >
          <StateMark state={routineMarkState(props.job())} size={12} />
        </View>
        <View
          role="button"
          accessibilityLabel={`routine-open-${props.job().id}`}
          hitSlop={touchSlop(STUDIO_TOUCH_MIN)}
          onPress={() => openEditRoutineDraft(props.job(), props.workspace)}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: compactLayout() ? layout.touchTarget : undefined,
            justifyContent: "center",
            gap: space.hair,
            cursor: "pointer",
            borderRadius: radii.xs,
            ...pressTransition(),
          }}
          activeStyle={tactileActiveStyle(0.99)}
          focusVisibleStyle={focusRingStyle()}
        >
          <Text
            style={{
              color: props.job().enabled ? palette().text : palette().textSecondary,
              fontSize: textSize(14),
              fontWeight: uiFontWeight("500"),
              lineHeight: textLineHeight(14, 1.35),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {props.job().name}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "baseline", minWidth: 0, gap: space.xs }}>
            <ScheduleText schedule={props.job().schedule} />
            <Text style={{ ...textStyle("caption", { tabular: true }), flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
              {`· ${(props.targetLabel ?? routineTargetLabel)(props.job())}`}
            </Text>
          </View>
          <If when={props.job().payload.text ?? ""}>
            {text => (
              <Text
                style={{
                  marginTop: space.hair,
                  color: palette().textSecondary,
                  fontSize: textSize(13),
                  lineHeight: textLineHeight(13, 1.45),
                  numberOfLines: compactLayout() ? 1 : 2,
                  textOverflow: "ellipsis",
                }}
              >
                {text()}
              </Text>
            )}
          </If>
          <If when={routineMetaLine(props.job())}>
            {meta => (
              <Text
                style={{
                  color: palette().textMuted,
                  fontSize: textSize(12),
                  fontVariant: ["tabular-nums"],
                  lineHeight: textLineHeight(12, 1.4),
                  numberOfLines: compactLayout() ? 2 : undefined,
                  textOverflow: "ellipsis",
                }}
              >
                {meta()}
              </Text>
            )}
          </If>
          <If when={props.job().state.lastError ?? ""}>
            {err => (
              <Text
                style={{
                  color: stateColor("failed"),
                  fontSize: textSize(12),
                  lineHeight: textLineHeight(12, 1.4),
                }}
              >
                {localizeHostError(err())}
              </Text>
            )}
          </If>
        </View>
        <MoreMenu
          accessibilityLabel={`routine-more-${props.job().id}`}
          tooltip={tr("routines.routineActions")}
          size="xs"
          items={routineMenuItems(props.job(), props.workspace)}
        />
        <ToggleSwitch
          value={props.job().enabled}
          accessibilityLabel={`routine-toggle-${props.job().id}`}
          onChange={() => void toggleRoutineEnabled(props.job())}
        />
      </View>
    </View>
  );
}

/** Quiet "Show all N" / "Show less" link under a capped list. */
function ExpandLink(props: { total: number; expanded: boolean; onToggle: () => void; accessibilityLabel: string }) {
  return (
    <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm }}>
      <View
        role="button"
        accessibilityLabel={props.accessibilityLabel}
        hitSlop={touchSlop(28)}
        onPress={props.onToggle}
        style={{
          alignSelf: "flex-start",
          marginTop: space.sm,
          paddingHorizontal: space.xs,
          minHeight: compactLayout() ? layout.touchTarget : 28,
          justifyContent: "center",
          borderRadius: radii.xs,
          cursor: "pointer",
          ...pressTransition(),
        }}
        activeStyle={tactileActiveStyle(0.97)}
        focusVisibleStyle={focusRingStyle()}
      >
        <Text style={{ color: palette().accent, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.35) }}>
          {props.expanded ? tr("common.showLess") : `${tr("common.showAll")} (${formatCount(props.total)})`}
        </Text>
      </View>
    </View>
  );
}

function RoutineRows(props: { jobs: readonly CronJobRecord[] }) {
  return <InsetGroup accessibilityLabel="routines-list">
    <Each of={props.jobs} key={job => job.id}>
      {(job, index) => <RoutineRow job={job} first={index() === 0} />}
    </Each>
  </InsetGroup>;
}

function FilteredRoutinesEmpty() {
  return (
    <StudioEmpty
      icon="calendar"
      message={tr("routines.emptyFilteredTitle")}
      detail={tr("routines.emptyFilteredSubtitle")}
      action={
        <Button
          label={tr("routines.showAllRoutines")}
          variant="secondary"
          size="sm"
          pill={false}
          accessibilityLabel="routines-empty-action"
          style={libraryTouchStyle()}
          onPress={() => {
            routineFilter.set("all");
            routineQuery.set("");
          }}
        />
      }
    />
  );
}

function RoutineListSection() {
  const isEmpty = () => routines().length === 0;
  return (
    <If
      when={!isEmpty() || routinesBusy()}
      else={
        <If when={!routinesError()}>
          <StudioEmpty
            icon="calendar"
            message={tr("routines.emptyTitle")}
            detail={tr("routines.emptySubtitle")}
          />
        </If>
      }
    >
      <StudioSection
        title={tr("routines.polish.listSection", { count: formatCount(visibleRoutines().length) || "0" })}
        trailing={
          <If when={!isEmpty() && routineFilter() === "all" && !routineQuery().trim()}>
            <LibrarySectionCount count={tr("routines.activeCount", { count: formatCount(activeRoutineCount()) || "0" })} />
          </If>
        }
      >
        <If when={routinesBusy() && isEmpty()}>
          <GallerySkeleton count={3} height={64} minColumn={560} />
        </If>
        <If when={!routinesBusy() || !isEmpty()}>
          <If
            when={visibleRoutines().length > 0}
            else={
              <If when={!routinesError() || !isEmpty()}>
                <FilteredRoutinesEmpty />
              </If>
            }
          >
            <RoutineRows jobs={visibleRoutines()} />
          </If>
        </If>
      </StudioSection>
    </If>
  );
}

// wave24-replica: listed from the account replica; each runs only on its
// target device, so the row names that device and offers no actions here.
function elsewhereSchedule(routine: AccountRoutineElsewhere): string {
  try {
    return routine.schedule && typeof routine.schedule === "object"
      ? formatScheduleSummary(routine.schedule as CronSchedule)
      : "";
  } catch {
    return "";
  }
}

function RoutinesElsewhereSection() {
  return (
    <StudioSection title={tr("accountRecords.routinesElsewhere.title")}>
      <InsetGroup accessibilityLabel="routines-elsewhere">
        <Each of={routinesElsewhere()} key={routine => routine.id}>
          {(routine, index) => (
            <InsetRow
              first={index() === 0}
              icon="calendar"
              label={routine().name || routine().id}
              detail={[
                elsewhereSchedule(routine()),
                routine().enabled === false ? tr("accountRecords.routinesElsewhere.paused") : "",
              ]
                .filter(Boolean)
                .join(" · ")}
              value={routineRunsOnLabel(routine())}
              tone={routine().enabled === false ? "muted" : "default"}
              accessibilityLabel={`routine-elsewhere-${routine().id}`}
            />
          )}
        </Each>
      </InsetGroup>
    </StudioSection>
  );
}

function CalendarGrid() {
  const gridMotion = createMotion();
  const monthKey = () => `${calendarYear()}-${calendarMonth()}`;
  let previousMonth = untracked(monthKey);
  effect(() => {
    const month = monthKey();
    if (month === previousMonth) return;
    previousMonth = month;
    if (motionReduced() || isHeadlessMotionSync()) return;
    void gridMotion.play({
      keyframes: { opacity: [0.86, 1] },
      duration: MOTION_DURATION.fast,
      easing: MOTION_LINEAR,
    });
  });
  return (
    <DesignSystemProvider appearance={componentAppearance()}>
    <View style={{ gap: space.xs }}>
      <LibraryCalendarGrid style={{ gap: space.hair }}>
        <Each of={weekdayShortLabels()} key="index">
          {(day, idx) => {
            const weekend = () => idx() >= 5;
            return <View style={{ alignItems: "center", paddingVertical: space.xs }}>
              <Text
                style={{
                  color: weekend() ? palette().textMuted : palette().textSecondary,
                  opacity: weekend() ? 0.75 : 1,
                  fontSize: textSize(11),
                  fontWeight: uiFontWeight("600"),
                  lineHeight: textLineHeight(11, 1.3),
                }}
              >
                {day()}
              </Text>
            </View>;
          }}
        </Each>
      </LibraryCalendarGrid>
      <LibraryCalendarGrid style={{ rowGap: space.xs, columnGap: space.hair, opacity: gridMotion.opacity }}>
        {/* Each slot keeps its button across page turns. Labels and presses follow its current date. */}
        <Each of={calendarCells()} key="index">
          {cell => {
            const selected = () => cell().isSelected;
            return <CalendarCell
              label={`routines-day-${cell().dayKey}`}
              selected={selected()}
              hitSlop={touchSlop(36)}
              tooltip={
                !compactLayout() && !partialCalendar() && cell().occurrenceCount > 0 ? (
                  <TooltipBubble
                    text={`${formatDate(calendarDate(cell().dayKey))} · ${formatPlural(
                      cell().occurrenceCount,
                      "format.occurrenceOne",
                      "format.occurrenceOther",
                    )}`}
                  />
                ) : undefined
              }
              onPress={() => selectCalendarDay(cell().dayKey)}
              style={{
                minWidth: 0,
                height: compactLayout() ? layout.touchTarget : 42,
                borderRadius: radii.md,
                borderCurve: "continuous",
                alignItems: "center",
                justifyContent: "center",
                gap: space.xs,
                cursor: "pointer",
                userSelect: "none",
                ...pressTransition(),
              }}
              hoverStyle={
                compactLayout()
                  ? undefined
                  : {
                      backgroundColor: selected() ? undefined : palette().panelHover,
                    }
              }
              activeStyle={tactileActiveStyle(0.95)}
              focusVisibleStyle={{ ...focusRingStyle(), outlineOffset: -1 }}
            >
              <View
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: radii.pill,
                  borderWidth: 1,
                  ...paintTransition(),
                  borderColor: cell().isToday && !cell().isSelected ? palette().accentBorder : "transparent",
                  backgroundColor: selected()
                    ? palette().actionSolid
                    : cell().isToday
                      ? palette().accentSoft
                      : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  adjustsFontSizeToFit
                  style={{
                    color: selected()
                      ? palette().actionSolidFg
                      : cell().isToday
                        ? palette().accent
                        : cell().inCurrentMonth
                          ? palette().text
                          : palette().textMuted,
                    opacity: cell().inCurrentMonth || selected() || cell().isToday ? 1 : 0.4,
                    fontSize: textSize(12),
                    fontWeight: uiFontWeight(cell().isToday || selected() ? "600" : "500"),
                    fontVariant: ["tabular-nums"],
                    lineHeight: textLineHeight(12, 1.2),
                    numberOfLines: 1,
                    maxWidth: "100%",
                    maxHeight: "100%",
                  }}
                >
                  {formatCount(cell().dayNumber)}
                </Text>
              </View>
              <View
                style={{
                  width: 4,
                  height: 4,
                  borderRadius: radii.pill,
                  backgroundColor:
                    cell().occurrenceCount > 0
                      ? selected() || cell().isToday
                        ? palette().accent
                        : palette().textSecondary
                      : "transparent",
                }}
              />
            </CalendarCell>;
          }}
        </Each>
      </LibraryCalendarGrid>
    </View>
    </DesignSystemProvider>
  );
}

/** Unified month calendar + selected day agenda card (split 2-column on wide canvas, stacked when narrow). */
function CalendarBlock(props: { stacked?: boolean } = {}) {
  const split = () => !props.stacked && !studioCompact() && !compactLayout();
  return (
    <View
      accessibilityLabel="routines-calendar-card"
      style={{
        borderRadius: radii.lg,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().panelRaised,
        flexDirection: split() ? "row" : "column",
        alignItems: "stretch",
        overflow: "hidden",
        minWidth: 0,
      }}
    >
      {/* Left pane: compact month header + tactile 7-column calendar grid */}
      <View
        style={{
          flex: split() ? 1.15 : undefined,
          minWidth: 0,
          borderRightWidth: split() ? 1 : 0,
          borderBottomWidth: split() ? 0 : 1,
          borderColor: palette().borderSubtle,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.hair,
            minHeight: 44,
            paddingLeft: space.lg,
            paddingRight: space.sm,
            borderBottomWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvasSubtle,
          }}
        >
          <Text
            role="header"
            style={{
              flex: 1,
              minWidth: 0,
              color: palette().text,
              fontSize: textSize(13),
              fontWeight: uiFontWeight("600"),
              fontVariant: ["tabular-nums"],
              lineHeight: textLineHeight(13, 1.3),
              numberOfLines: 1,
            }}
          >
            {formatMonthYear(calendarYear(), calendarMonth())}
          </Text>
          <IconButton
            icon="chevron-left"
            size={compactLayout() ? "md" : "xs"}
            accessibilityLabel="routines-cal-prev"
            tooltip={tr("routines.prevMonth")}
            style={
              compactLayout()
                ? {
                    width: layout.touchTarget,
                    height: layout.touchTarget,
                    minWidth: layout.touchTarget,
                    minHeight: layout.touchTarget,
                  }
                : undefined
            }
            onPress={() => stepCalendarMonth(-1)}
          />
          <Button
            label={tr("common.today")}
            size={compactLayout() ? "md" : "xs"}
            variant="ghost"
            accessibilityLabel="routines-cal-today"
            style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
            onPress={() => jumpCalendarToday()}
          />
          <IconButton
            icon="chevron-right"
            size={compactLayout() ? "md" : "xs"}
            accessibilityLabel="routines-cal-next"
            tooltip={tr("routines.nextMonth")}
            style={
              compactLayout()
                ? {
                    width: layout.touchTarget,
                    height: layout.touchTarget,
                    minWidth: layout.touchTarget,
                    minHeight: layout.touchTarget,
                  }
                : undefined
            }
            onPress={() => stepCalendarMonth(1)}
          />
        </View>
        <View style={{ paddingHorizontal: space.md, paddingVertical: space.md }}>
          <CalendarGrid />
          <If when={partialCalendar()}>
            <Text style={{ ...textStyle("caption"), marginTop: space.sm, textAlign: "center" }}>
              {tr("routines.partialMonth")}
            </Text>
          </If>
        </View>
      </View>
      <CalendarAgenda split={split()} />
    </View>
  );
}

/** The same agenda shows either upcoming tasks or the runs on a selected day. */
function CalendarAgenda(props: { split: boolean }) {
  const expanded = signal(false);
  const day = selectedCalendarDay;
  const items = () => day() ? selectedDayOccurrences() : dueNext24Hours();
  const visible = computed(() => expanded() ? items() : items().slice(0, AGENDA_ROW_CAP));
  const tomorrow = (key: string) => !day() && key !== dateKeyOf(new Date());
  const previewNotice = () => {
    if (agendaStatus() === "unavailable") return tr("routines.previewNeedsHostUpdate");
    if (agendaStatus() === "failed") return tr("routines.previewFailed");
    return "";
  };
  const wideTime = computed(() => visible().some(item => tomorrow(item.dayKey)));
  effect(() => {
    day();
    expanded.set(false);
  });

  return (
    <View style={{ flex: props.split ? 1 : undefined, minWidth: 0 }} accessibilityLabel={day() ? "routines-day-section" : "routines-due-section"}>
      <View style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: layout.touchTarget,
        paddingHorizontal: space.lg,
        borderBottomWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvasSubtle,
      }}>
        <Text role="header" style={{ ...textStyle("label", { tabular: true }), flex: 1, minWidth: 0, fontWeight: uiFontWeight("600") }}>
          {day() ? formatDate(calendarDate(day())) : tr("routines.polish.dueSection")}
        </Text>
        <If when={items().length > 0 && agendaStatus() !== "partial"}>
          <Text style={textStyle("caption", { tabular: true, color: palette().accent })}>
            {day() ? formatPlural(items().length, "format.occurrenceOne", "format.occurrenceOther") : formatCount(items().length)}
          </Text>
        </If>
        <If when={day()}>
          <Button label={tr("routines.showUpcoming")} variant="ghost" size="sm" accessibilityLabel="task-board-clear-day"
            style={libraryTouchStyle()} onPress={() => selectCalendarDay("")} />
        </If>
      </View>
      <If when={agendaStatus() === "partial"}>
        <Text style={{ ...textStyle("caption"), paddingHorizontal: space.lg, paddingTop: space.md }}>
          {tr("routines.partialDay")}
        </Text>
      </If>
      <If
        when={items().length > 0}
        else={
          <View style={{ flex: props.split ? 1 : undefined, alignItems: "center", justifyContent: "center",
            paddingHorizontal: space.lg, paddingVertical: space.xl, gap: space.xs }}>
            <If when={agendaStatus() === "loading"} else={
              <If when={previewNotice()} else={
                <>
                  <Icon name="calendar" size={18} color={palette().textMuted} />
                  <Text style={{ ...textStyle("caption"), textAlign: "center" }}>
                    {tr(day() ? "routines.noRunsOnDate" : "routines.noneDueNext24h")}
                  </Text>
                </>
              }>
                {message => <Text accessibilityLabel="routines-preview-unavailable"
                  style={{ ...textStyle("caption"), textAlign: "center" }}>{message()}</Text>}
              </If>
            }>
              <Spinner size={16} />
            </If>
          </View>
        }
      >
        <Each of={visible()} key={occ => `${occ.job.id}:${occ.atMs}`}>
          {(occ, index) => (
            <InsetRow
              first={index() === 0}
              leading={<TimeLabel wide={wideTime()} label={tomorrow(occ().dayKey)
                ? tr("routines.tomorrowTime", { time: occ().timeLabel }) : occ().timeLabel} />}
              label={occ().job.name}
              detail={routineTargetLabel(occ().job)}
              chevron
              accessibilityLabel={`routine-${day() ? "day" : "due"}-${occ().job.id}-${occ().atMs}`}
              onPress={() => openEditRoutineDraft(occ().job)}
            />
          )}
        </Each>
        <If when={items().length > AGENDA_ROW_CAP}>
          <ExpandLink total={items().length} expanded={expanded()}
            accessibilityLabel={day() ? "routines-day-expand" : "routines-due-expand"}
            onToggle={() => expanded.update(open => !open)} />
        </If>
      </If>
    </View>
  );
}

function RoutineEditorModal(props: { assistantSessions?: () => SessionSummary[] }) {
  const everyCheck = () => schedulePreviewLine("every");
  const cronCheck = () => schedulePreviewLine("cron");
  const atCheck = () => schedulePreviewLine("at");
  const targetIsAssistant = () =>
    Boolean(routineDraft().assistantWorkspace) ||
    isAssistantWorkspace(workspaces().find(w => w.id === routineDraft().workspaceId));
  const canSave = () => !routinesBusy() && Boolean(routineDraft().name.trim()) && Boolean(routineDraft().prompt.trim());
  const otherWorkspaceSessions = signal<SessionSummary[]>([]);
  let sessionsTicket = 0;

  effect(() => {
    const open = editorOpen();
    const targetKind = routineDraft().targetKind ?? "workspace";
    const wsId = routineDraft().workspaceId;
    const device = deviceContext();
    if (!open || props.assistantSessions || targetKind !== "session" || !wsId || wsId === activeWorkspaceId()) {
      sessionsTicket += 1;
      otherWorkspaceSessions.set([]);
      return;
    }
    const fleetRows = fleetWorkspaceByKey({ deviceId: device, workspaceId: wsId })?.sessions ?? [];
    otherWorkspaceSessions.set(
      fleetRows.map(row => ({
        sessionId: row.sessionId,
        sessionName: row.title || row.sessionId,
        agentType: row.agentType,
      })),
    );
    const ticket = ++sessionsTicket;
    untracked(() => {
      void listSessions(wsId, 50, undefined, device ? { target: device } : undefined)
        .then(page => {
          if (ticket === sessionsTicket) otherWorkspaceSessions.set(page.sessions ?? []);
        })
        .catch(() => undefined);
    });
  });

  return (
    <ModalDialog
      open={editorOpen()}
      title={routineDraft().editingJobId ? tr("routines.editModalTitle") : tr("routines.newRoutine")}
      size="md"
      onClose={() => closeRoutineEditor()}
      onSubmit={() => {
        if (canSave()) void saveRoutineDraft();
      }}
      footer={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            label={tr("common.cancel")}
            variant="ghost"
            size="sm"
            accessibilityLabel="routine-cancel"
            style={libraryTouchStyle()}
            onPress={() => closeRoutineEditor()}
          />
          <Button
            label={tr("routines.saveRoutine")}
            variant="primary"
            size="sm"
            pill={false}
            leadingIcon="calendar"
            loading={routinesBusy()}
            disabled={!canSave()}
            accessibilityLabel="routine-save"
            style={libraryTouchStyle()}
            onPress={() => void saveRoutineDraft()}
          />
        </View>
      }
    >
      <View style={{ gap: space.lg }}>
        <If when={routineFormError()}>
          {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
        </If>

        {/* Identity & Prompt */}
        <View style={{ gap: space.md }}>
          <LibraryModalField label={tr("routines.routineName")}>
            <InputBox
              size="md"
              variant="soft"
              value={routineDraft().name}
              placeholder={tr("routines.routineNamePlaceholder")}
              accessibilityLabel="routine-name-input"
              onChange={name => updateRoutineDraft({ name })}
            />
          </LibraryModalField>
          <LibraryModalField label={tr("routines.promptInstruction")}>
            <InputBox
              variant="soft"
              multiline
              minHeight={84}
              value={routineDraft().prompt}
              placeholder={tr("routines.promptPlaceholder")}
              accessibilityLabel="routine-prompt-input"
              onChange={prompt => updateRoutineDraft({ prompt })}
            />
          </LibraryModalField>
        </View>

        <LibraryModalDivider />

        {/* Schedule */}
        <View style={{ gap: space.md }}>
          <LibraryModalField label={tr("routines.scheduleKind")}>
            <SegmentedTabs
              size="md"
              fill
              accessibilityLabel="routine-schedule-kind"
              options={scheduleKindSegmentOptions()}
              value={routineDraft().scheduleKind}
              onChange={kind => updateRoutineDraft({ scheduleKind: kind })}
            />
          </LibraryModalField>

          <If when={routineDraft().scheduleKind === "every"}>
            <View style={{ gap: space.sm }}>
              <LibraryModalField label={tr("routines.intervalMinutes")}>
                <InputBox
                  size="md"
                  variant="soft"
                  monospace
                  value={routineDraft().everyMinutes}
                  placeholder="30"
                  accessibilityLabel="routine-every-minutes"
                  onChange={everyMinutes => updateRoutineDraft({ everyMinutes })}
                />
              </LibraryModalField>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                <Each of={EVERY_PRESET_MINUTES} key={mins => String(mins)}>
                  {mins => (
                    <LibraryPresetChip
                      label={formatDuration(mins() * 60_000)}
                      active={routineDraft().everyMinutes.trim() === String(mins())}
                      onPress={() => updateRoutineDraft({ everyMinutes: String(mins()) })}
                    />
                  )}
                </Each>
              </View>
              <Text
                style={{
                  color: everyCheck().valid ? palette().textMuted : stateColor("failed"),
                  fontSize: textSize(12),
                  fontVariant: ["tabular-nums"],
                  lineHeight: textLineHeight(12, 1.4),
                }}
              >
                {everyCheck().text}
              </Text>
            </View>
          </If>

          <If when={routineDraft().scheduleKind === "cron"}>
            <View style={{ gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "flex-start", flexWrap: "wrap", gap: space.sm }}>
                <LibraryModalField label={tr("routines.cronExpression")} style={{ flex: 2, minWidth: 160 }}>
                  <InputBox
                    size="md"
                    variant="soft"
                    monospace
                    value={routineDraft().cronExpr}
                    placeholder="0 9 * * 1-5"
                    accessibilityLabel="routine-cron-expr"
                    onChange={cronExpr => updateRoutineDraft({ cronExpr })}
                  />
                </LibraryModalField>
                <LibraryModalField label={tr("routines.timezoneOptional")} style={{ flex: 1, minWidth: 110 }}>
                  <InputBox
                    size="md"
                    variant="soft"
                    monospace
                    value={routineDraft().cronTz}
                    placeholder="UTC"
                    accessibilityLabel="routine-cron-tz"
                    onChange={cronTz => updateRoutineDraft({ cronTz })}
                  />
                </LibraryModalField>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                <Each of={cronPresets()} key={p => p.expr}>
                  {preset => (
                    <LibraryPresetChip
                      label={preset().label}
                      active={routineDraft().cronExpr.trim() === preset().expr}
                      onPress={() => updateRoutineDraft({ cronExpr: preset().expr })}
                    />
                  )}
                </Each>
              </View>
              <Text
                style={{
                  color: cronCheck().valid ? palette().textMuted : stateColor("needs_you"),
                  fontSize: textSize(12),
                  fontVariant: ["tabular-nums"],
                  lineHeight: textLineHeight(12, 1.4),
                }}
              >
                {cronCheck().text}
              </Text>
            </View>
          </If>

          <If when={routineDraft().scheduleKind === "at"}>
            <View style={{ gap: space.xs }}>
              <LibraryModalField label={tr("routines.runOnceAt")}>
                <InputBox
                  size="md"
                  variant="soft"
                  monospace
                  value={routineDraft().atIso}
                  placeholder="2026-11-20T09:00:00Z"
                  accessibilityLabel="routine-at-iso"
                  onChange={atIso => updateRoutineDraft({ atIso })}
                />
              </LibraryModalField>
              <Text
                style={{
                  color: atCheck().valid ? palette().textMuted : stateColor("needs_you"),
                  fontSize: textSize(12),
                  fontVariant: ["tabular-nums"],
                  lineHeight: textLineHeight(12, 1.4),
                }}
              >
                {atCheck().text}
              </Text>
            </View>
          </If>
        </View>

        <LibraryModalDivider />

        {/* Target & Delivery */}
        <View style={{ gap: space.md }}>
          <If
            when={Boolean(routineDraft().preservedTarget) && !routineDraft().assistantWorkspace}
            else={
              <View style={{ gap: space.md }}>
                <LibraryModalField label={tr("routines.targetDelivery")}>
                  <SegmentedTabs
                    size="md"
                    fill
                    value={routineDraft().targetKind ?? "workspace"}
                    options={[
                      { value: "workspace", label: tr("routines.targetNewSession"), accessibilityLabel: "routine-target-workspace" },
                      { value: "session", label: tr("routines.targetExistingSession"), accessibilityLabel: "routine-target-session" },
                    ]}
                    onChange={kind => updateRoutineDraft({ targetKind: kind })}
                  />
                </LibraryModalField>
                <View style={{ flexDirection: "row", alignItems: "flex-start", flexWrap: "wrap", gap: space.sm }}>
                  <If when={!routineDraft().assistantWorkspace}>
                    <LibraryModalField label={tr("routines.targetWorkspace")} style={{ flex: 1, minWidth: 150 }}>
                      <SelectDropdown
                        size="md"
                        options={workspaceSelectOptions()}
                        value={routineDraft().workspaceId}
                        placeholder={tr("routines.selectWorkspace")}
                        accessibilityLabel="routine-workspace-select"
                        style={{ width: "100%" }}
                        onChange={wsId => updateRoutineDraft({ workspaceId: wsId })}
                      />
                    </LibraryModalField>
                  </If>
                  <If when={!routineDraft().assistantWorkspace || routineDraft().targetKind === "session"}>
                    <LibraryModalField
                      label={
                        (routineDraft().targetKind ?? "workspace") === "session"
                          ? tr("routines.targetSessionLabel")
                          : tr("routines.agentMode")
                      }
                      style={{ flex: 1, minWidth: 150 }}
                    >
                      <If
                        when={(routineDraft().targetKind ?? "workspace") === "session"}
                        else={
                          <SelectDropdown
                            size="md"
                            options={agentOptions(targetIsAssistant())}
                            value={targetIsAssistant() ? "Claw" : routineDraft().agentType}
                            disabled={targetIsAssistant()}
                            accessibilityLabel="routine-agent-select"
                            style={{ width: "100%" }}
                            onChange={agentType => updateRoutineDraft({ agentType })}
                          />
                        }
                      >
                        <SelectDropdown
                          size="md"
                          searchable
                          options={routineSessionOptions(
                            props.assistantSessions
                              ? props.assistantSessions()
                              : routineDraft().workspaceId === activeWorkspaceId()
                                ? sessions()
                                : otherWorkspaceSessions(),
                          )}
                          value={routineDraft().sessionId || null}
                          placeholder={tr("routines.selectSession")}
                          emptyLabel={tr(props.assistantSessions
                            ? "assistants.page.sessionsEmpty"
                            : "routines.sessionsOtherWorkspace")}
                          accessibilityLabel="routine-session-select"
                          style={{ width: "100%" }}
                          onChange={sessionId => updateRoutineDraft({ sessionId })}
                        />
                      </If>
                    </LibraryModalField>
                  </If>
                </View>
              </View>
            }
          >
            <InlineBanner
              tone="neutral"
              icon="pin"
              title={tr("routines.pinnedSessionPreserved")}
              message={tr("routines.pinnedSessionHint")}
            />
          </If>

          <LibraryModalField label={tr("routines.deliveryTitle")}>
            <SelectDropdown
              size="md"
              options={policyOptions()}
              value={routineDraft().reportPolicy}
              accessibilityLabel="routine-policy-select"
              style={{ width: "100%" }}
              onChange={reportPolicy => updateRoutineDraft({ reportPolicy })}
            />
          </LibraryModalField>
        </View>

        <LibraryModalDivider />

        <LibraryModalToggleRow
          label={tr("routines.enabledOnSchedule")}
          description={tr("routines.enabledOnScheduleHint")}
          value={routineDraft().enabled}
          accessibilityLabel="routine-draft-enabled"
          onChange={enabled => updateRoutineDraft({ enabled })}
        />
      </View>
    </ModalDialog>
  );
}

/** Sessions a routine can run in, for either the active workspace or another selected workspace. */
function routineSessionOptions(sessionList: SessionSummary[]): SelectDropdownOption<string>[] {
  const options = sessionList.map(session => ({
    value: session.sessionId,
    label: session.sessionName || session.sessionId,
    accessibilityLabel: `routine-session-option-${session.sessionId}`,
  }));
  const current = routineDraft().sessionId;
  if (current && !options.some(option => option.value === current)) {
    options.push({ value: current, label: current, accessibilityLabel: `routine-session-option-${current}` });
  }
  return options;
}

export function AssistantRoutinesSection(props: {
  workspace: CronWorkspaceRef & { workspaceId: string };
  assistantSessions: () => SessionSummary[];
}) {
  const reload = () => loadRoutines(props.workspace.workspaceId);
  effect(() => {
    void deviceContext();
    void props.workspace.workspaceId;
    untracked(() => {
      ensureCronHostReady();
      void reload();
    });
  });
  cleanup(subscribeRoutinesChanged(reload));
  cleanup(() => {
    if (routineDraft().assistantWorkspace?.workspaceId === props.workspace.workspaceId) closeRoutineEditor();
  });

  const start = () => openCreateRoutineDraft(props.workspace);
  const targetLabel = (job: CronJobRecord) => {
    const target = job.target;
    if (target.kind === "workspace") return tr("routines.targetNewSession");
    const session = props.assistantSessions().find(item => item.sessionId === target.sessionId);
    return session?.sessionName || routineTargetLabel(job);
  };

  return (
    <StudioSection
      title={tr("assistants.page.scheduledSessionsTitle")}
      accessibilityLabel="assistant-routines-section"
      trailing={
        <>
          <LibraryRefreshButton
            tooltip={tr("routines.refreshTooltip")}
            accessibilityLabel="assistant-routines-refresh"
            disabled={routinesBusy()}
            onPress={() => void reload()}
          />
          <LibraryActionButton
            label={tr("routines.newRoutine")}
            variant="secondary"
            leadingIcon="plus"
            accessibilityLabel="assistant-routines-new"
            disabled={routinesBusy() || (routines().length === 0 && Boolean(routinesError()))}
            onPress={start}
          />
        </>
      }
    >
      <If when={routinesError()}>
        {error => <FloatingNotice tone="danger" message={localizeHostError(error())} />}
      </If>
      <If when={routinesBusy() && routines().length === 0}>
        <GallerySkeleton count={2} height={64} minColumn={560} />
      </If>
      <If when={!routinesBusy() && !routinesError() && routines().length === 0}>
        <StudioEmpty icon="calendar" message={tr("routines.emptyTitle")} />
      </If>
      <If when={routines().length > 0}>
        <InsetGroup accessibilityLabel="assistant-routines-list">
          <Each of={routines()} key={job => job.id}>
            {(job, index) => (
              <RoutineRow job={job} first={index() === 0} workspace={props.workspace} targetLabel={targetLabel} />
            )}
          </Each>
        </InsetGroup>
      </If>
      <RoutineEditorModal assistantSessions={props.assistantSessions} />
    </StudioSection>
  );
}

function RoutinesToolbar() {
  return (
    <>
      <LibraryToolbar
        accessibilityLabel="routines-toolbar"
        leading={
          <If when={routines().length > 0}>
            <TabGroup size="sm" items={filterTabOptions()} value={routineFilter()} onChange={next => routineFilter.set(next)} />
          </If>
        }
        primary={
          <>
            <LibraryRefreshButton
              accessibilityLabel="routines-refresh"
              tooltip={tr("routines.refreshTooltip")}
              disabled={routinesBusy()}
              onPress={() => void loadRoutines()}
            />
            <LibraryActionButton
              label={tr("routines.newRoutine")}
              leadingIcon="plus"
              accessibilityLabel="routines-new"
              onPress={() => openCreateRoutineDraft()}
            />
          </>
        }
      />
      <If when={routines().length > 4 || routineQuery().trim().length > 0}>
        <LibraryFilterBar accessibilityLabel="routines-filter-bar">
          <SearchField
            surface="filter"
            size="sm"
            pill={false}
            value={routineQuery()}
            placeholder={tr("routines.polish.searchPlaceholder")}
            accessibilityLabel="routines-search-input"
            style={{ flex: 1, minWidth: 0, ...libraryTouchStyle() }}
            onChange={value => routineQuery.set(value)}
          />
        </LibraryFilterBar>
      </If>
    </>
  );
}

/** One schedule list per runtime, with the calendar beside it when space permits. */
export function RoutinesScene() {
  const sideCalendar = signal(false);
  const showCalendar = () => !routinesError() || routines().length > 0;
  effect(() => {
    const device = deviceContext();
    untracked(() => {
      routineQuery.set("");
      routineFilter.set("all");
      ensureCronHostReady();
      void loadRoutines();
      void loadAccountRecords(device);
    });
  });
  cleanup(subscribeRoutinesChanged());

  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: palette().canvas }}>
      <CaptionDragStrip />
      <View
        onLayout={event => {
          trackStudioWidth(event);
          sideCalendar.set(event.bounds.size.width >= SIDE_CALENDAR_MIN_WIDTH);
        }}
        style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "row" }}
      >
        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
          <DevicePageHeader title={tr("nav.routines")} />
          <RoutinesToolbar />
          <StudioBody style={libraryBodyStyle()}>
            <If when={routinesError()}>
              {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
            </If>
            <RoutineListSection />
            <If when={showCalendar() && !sideCalendar()}>
              <CalendarBlock />
            </If>
            <If when={routinesElsewhere().length > 0}>
              <RoutinesElsewhereSection />
            </If>
          </StudioBody>
        </Scroll>
        <If when={showCalendar() && sideCalendar()}>
          <Scroll
            wheelLineHeight={desktopWheelLineHeight()}
            smoothWheel
            accessibilityLabel="routines-calendar-panel"
            style={{
              width: 340,
              flexShrink: 0,
              alignSelf: "stretch",
              minHeight: 0,
              borderLeftWidth: 1,
              borderColor: palette().borderSubtle,
            }}
            contentStyle={{ paddingHorizontal: space.xl, paddingTop: space.xxl, paddingBottom: space.x3l }}
          >
            <CalendarBlock stacked />
          </Scroll>
        </If>
      </View>
      <RoutineEditorModal />
    </View>
  );
}

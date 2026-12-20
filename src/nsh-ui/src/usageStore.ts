// One device-scoped read per selected range. The six-month response carries
// the calendar together with the same window's optional statistics.

import { signal } from "nsh";
import { backendConnection, invokeCommand } from "./bridge";
import { deviceContext } from "./state";
import { isCommandUnavailable } from "./hostCommands";
import { localTimeZone, readUsageActivity, USAGE_ACTIVITY_COMMAND, USAGE_ACTIVITY_MONTHS, type UsageActivityView } from "./usageActivity";

/** One aggregated row: a model, a group or an endpoint. */
export interface UsageEntry {
  key: string;
  name: string;
  providerName: string | null;
  requests: number;
  tokens: number;
  cacheHitRate: number | null;
}

/** One bucket of the trend the host chose for this range. */
export interface UsageBucket {
  bucket: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export interface UsageTotals {
  requests: number;
  unknownRequests: number;
  failedRequests: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheReportedInputTokens: number;
}

export const USAGE_CALENDAR_RANGE = "lastSixMonths";
export const USAGE_RANGES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "last24Hours", label: "24h" },
  { value: "today", label: "Today" },
  { value: "thisWeek", label: "This week" },
  { value: "thisMonth", label: "This month" },
  { value: USAGE_CALENDAR_RANGE, label: "Last 6 months" },
  { value: "all", label: "All" },
];

/** The two ways the desktop groups the same usage: by model, or by group. */
export const USAGE_DISTRIBUTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "model", label: "Model" },
  { value: "group", label: "Group" },
];

/** How many distribution rows are drawn before "Show all". */
const DISTRIBUTION_ROWS = 5;

export const usageRange = signal("thisMonth");
export const usageLoading = signal(false);
export const usageTotals = signal<UsageTotals | null>(null);
export const usageModels = signal<UsageEntry[]>([]);
export const usageGroups = signal<UsageEntry[]>([]);
/** Per-endpoint totals; the desktop lists these under the detail rows. */
export const usageEndpoints = signal<UsageEntry[]>([]);
/** `model` or `group`; both are read in one answer and only one is drawn. */
export const usageDistribution = signal("model");
/** The reader's filter over the distribution rows; empty shows everything. */
export const usageEntryFilter = signal("");
/** False while the distribution shows its first five rows only. */
export const usageExpanded = signal(false);
export const usageBuckets = signal<UsageBucket[]>([]);
export const usageGranularity = signal("");
export const usageNotice = signal("");
export const usageCalendar = signal<UsageActivityView | null>(null);
export const usageCalendarUnavailable = signal(false);
/** The host refused the command because it does not offer usage statistics. */
export const usageUnsupported = signal(false);
function usageScope() {
  return { connection: backendConnection(), target: deviceContext(), timeZone: localTimeZone() };
}

type UsageScope = ReturnType<typeof usageScope>;
let loadedScope: UsageScope | null = null;
let rangeRequest = 0;

function sameUsageScope(left: UsageScope, right: UsageScope | null): boolean {
  return left.connection === right?.connection && left.target === right.target && left.timeZone === right.timeZone;
}

function isCurrentUsageDevice(scope: UsageScope): boolean {
  return backendConnection() === scope.connection && deviceContext() === scope.target;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readEntry(record: Record<string, unknown>): UsageEntry {
  return {
    key: String(record.key ?? ""),
    name: String(record.name ?? record.key ?? ""),
    providerName: typeof record.providerName === "string" ? record.providerName : null,
    requests: number(record.requests),
    tokens: number(record.tokens),
    cacheHitRate: optionalNumber(record.cacheHitRate),
  };
}

/** One of the host's grouped lists, busiest first, the way the desktop sorts. */
function readEntries(raw: unknown): UsageEntry[] {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map(entry => readEntry((entry ?? {}) as Record<string, unknown>))
    .sort((left, right) => right.tokens - left.tokens);
}

/** Buckets for the selected period, in host order. */
function readBuckets(raw: unknown): UsageBucket[] {
  const trend = Array.isArray(raw) ? raw : [];
  return trend.map(entry => {
    const record = (entry ?? {}) as Record<string, unknown>;
    return {
      bucket: String(record.bucket ?? ""),
      inputTokens: number(record.inputTokens),
      outputTokens: number(record.outputTokens),
      cachedTokens: number(record.cacheReadTokens),
    };
  });
}

/** A range shorter than a day is bucketed by hour, the way the desktop asks. */
function granularityFor(range: string): string {
  return range === "last24Hours" || range === "today" ? "hour" : "day";
}

function clearUsageRange(): void {
  usageTotals.set(null);
  usageCalendar.set(null);
  usageModels.set([]);
  usageGroups.set([]);
  usageEndpoints.set([]);
  usageBuckets.set([]);
  usageGranularity.set("");
}

async function readUsageRange(scope: UsageScope, keepContent: boolean): Promise<void> {
  const request = ++rangeRequest;
  const range = usageRange();
  const { target, timeZone } = scope;
  const current = () => request === rangeRequest && isCurrentUsageDevice(scope);
  usageLoading.set(true);
  usageNotice.set("");
  usageUnsupported.set(false);
  usageCalendarUnavailable.set(false);
  if (!keepContent) clearUsageRange();
  try {
    const calendar = range === USAGE_CALENDAR_RANGE;
    const common = { includeSubagent: true, ...(timeZone ? { timeZone } : {}) };
    const result = calendar
      ? await invokeCommand<Record<string, unknown>>(USAGE_ACTIVITY_COMMAND,
          { ...common, months: USAGE_ACTIVITY_MONTHS, includeStatistics: true }, { target })
      : await invokeCommand<Record<string, unknown>>("get_token_usage_statistics",
          { ...common, timeRange: range, granularity: granularityFor(range) }, { target });
    if (!current()) return;
    const activity = calendar ? readUsageActivity(result) : null;
    const stats = (calendar ? result.statistics : result) as Record<string, unknown> | undefined;
    // Older hosts still return the calendar. Never fill missing metrics with
    // zeros or a different period's totals.
    if (!stats) clearUsageRange();
    usageCalendar.set(activity);
    if (stats) {
      usageTotals.set({
        requests: number(stats.totalRequests),
        unknownRequests: number(stats.unknownUsageRequests),
        failedRequests: number(stats.failedRequests),
        tokens: activity ? activity.totalTokens : number(stats.totalTokens),
        inputTokens: number(stats.totalInputTokens),
        outputTokens: number(stats.totalOutputTokens),
        cachedTokens: number(stats.totalCachedTokens),
        cacheWriteTokens: number(stats.totalCacheWriteTokens),
        cacheReportedInputTokens: number(stats.totalCacheReportedInputTokens),
      });
      usageModels.set(readEntries(stats.byModel));
      usageGroups.set(readEntries(stats.byGroup));
      usageEndpoints.set(readEntries(stats.byEndpoint));
      usageBuckets.set(readBuckets(stats.trend));
      usageGranularity.set(typeof stats.granularity === "string" ? stats.granularity : "");
    }
  } catch (error) {
    if (!current()) return;
    const message = error instanceof Error ? error.message : String(error);
    if (range === USAGE_CALENDAR_RANGE && isCommandUnavailable(error, USAGE_ACTIVITY_COMMAND)) {
      clearUsageRange();
      usageCalendarUnavailable.set(true);
    } else if (message.includes("token_usage_statistics_unsupported")) {
      clearUsageRange();
      usageUnsupported.set(true);
    } else {
      usageNotice.set(message);
    }
  } finally {
    if (request === rangeRequest) {
      if (!isCurrentUsageDevice(scope)) loadedScope = null;
      usageLoading.set(false);
    }
  }
}

/** Refresh on entry, retaining the current device's figures during the read. */
export async function loadUsage(range = usageRange()): Promise<void> {
  const scope = usageScope();
  const keepContent = sameUsageScope(scope, loadedScope) && range === usageRange();
  if (keepContent && usageLoading()) return;
  if (!keepContent) {
    usageEntryFilter.set("");
    usageExpanded.set(false);
  }
  loadedScope = scope;
  usageRange.set(range);
  await readUsageRange(scope, keepContent);
}

/**
 * Switches between the model and group view of the same answer. The desktop
 * clears its filter and collapses the list on every switch, so the two views
 * cannot inherit each other's narrowing.
 */
export function chooseUsageDistribution(kind: string): void {
  if (usageDistribution() === kind) return;
  usageDistribution.set(kind);
  usageEntryFilter.set("");
  usageExpanded.set(false);
}

/** Narrowing the rows collapses them, so a new filter starts from the top five. */
export function setUsageEntryFilter(text: string): void {
  usageEntryFilter.set(text);
  usageExpanded.set(false);
}

export function toggleUsageExpanded(): void {
  usageExpanded.set(!usageExpanded());
}

/** The rows of the selected view, before the filter is applied. */
export function usageDistributionRows(): UsageEntry[] {
  return usageDistribution() === "group" ? usageGroups() : usageModels();
}

/**
 * The rows the distribution draws: the filter matched against the same text the
 * rows show, cut to five unless the reader asked for all of them. `total` is the
 * match count, so a filter that matches nothing is told apart from an empty host
 * answer, and `hidden` decides whether "Show all" is offered.
 */
export function usageVisibleRows(): {
  rows: UsageEntry[];
  total: number;
  hidden: boolean;
} {
  const query = usageEntryFilter().trim().toLowerCase();
  const matched = query
    ? usageDistributionRows().filter(entry =>
        `${entry.name} ${entry.providerName ?? ""}`.toLowerCase().includes(query))
    : usageDistributionRows();
  const rows = usageExpanded() ? matched : matched.slice(0, DISTRIBUTION_ROWS);
  return { rows, total: matched.length, hidden: matched.length > DISTRIBUTION_ROWS };
}

/** The overall cache hit rate, or `null` when no request reported telemetry. */
export function usageCacheHitRate(totals: UsageTotals): number | null {
  if (totals.cacheReportedInputTokens <= 0) return null;
  return totals.cachedTokens / totals.cacheReportedInputTokens;
}

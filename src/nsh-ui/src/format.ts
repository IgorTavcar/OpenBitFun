/** Text, date, duration, and count helpers shared by the scenes. */

import type { TranscriptItemView, TranscriptToolView, TranscriptTurnView } from "./api";
import { currentLocale, tr, type AppLocale, type MessageKey } from "./i18n";
import { effectiveToolInvocation, normalizeToolName } from "./toolPresentation";

/**
 * Readers over the host's transcript view (`get_session_transcript_view`).
 *
 * The host projects persisted turns once for every client: the user's message as
 * written, then thinking, answer text and tool calls in the order they happened,
 * subagent work nested under the call that started it. These helpers only pick
 * what a scene draws from that view; they never re-order, filter or infer.
 */
function viewOf(turn: unknown): TranscriptTurnView | null {
  if (!turn || typeof turn !== "object") return null;
  const record = turn as Partial<TranscriptTurnView>;
  return Array.isArray(record.items) && record.user && typeof record.user === "object"
    ? (record as TranscriptTurnView)
    : null;
}

/** A short summary of what a turn said (its user and answer text, not its reasoning). */
export function turnToText(turn: unknown, limit = 400): string {
  const parts = turnParts(turn).filter(part => part.role !== "thinking");
  const text = parts
    .map(part => part.text.replace(/\uE200visualize\uE202[\s\S]*?\uE201/g, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

export interface TurnPart {
  role: "user" | "assistant" | "other" | "thinking";
  text: string;
  /** What a thinking block is, when the host said: reasoning, or a summary of it. */
  reasoningKind?: "reasoning" | "summary";
}

/** The readable parts of one turn, in the view's order: the user, then thinking and answers. */
export function turnParts(turn: unknown): TurnPart[] {
  const view = viewOf(turn);
  if (!view) return [];
  const parts: TurnPart[] = [];
  if (view.user.text.trim()) parts.push({ role: "user", text: view.user.text });
  for (const item of view.items) {
    if (item.kind === "thinking" && item.text.trim()) {
      parts.push({ role: "thinking", text: item.text, ...(item.reasoningKind ? { reasoningKind: item.reasoningKind } : {}) });
    } else if (item.kind === "text" && item.text.trim()) {
      parts.push({ role: "assistant", text: item.text });
    }
  }
  return parts;
}

/** One tool invocation a turn made, ready for a card. */
export interface ToolCallView {
  id?: string;
  name: string;
  detail: string;
  ptcParentId?: string;
  ptcToolCounts?: TranscriptToolView["ptcToolCounts"];
  /** The arguments as they were, so a card can read the ones it understands. */
  input?: unknown;
  /** True while tool parameters are still streaming before `Started`. */
  streamingParams?: boolean;
  /** Bounded raw JSON argument stream, kept for live artifact previews. */
  partialParams?: string;
  /** A complete model-authored caption available even if Started omits the input. */
  streamedActivityLabel?: string;
  /** Persisted execution status (e.g. `completed`, `error`, `running`, `cancelled`). */
  status?: string;
  interruptionReason?: string;
  /** Whether the tool succeeded, when a `toolResult` is present. */
  success?: boolean;
  /** Error message returned by a failed tool call. */
  error?: string;
  /** Tool execution result payload, when persisted. */
  result?: unknown;
  /** What the model was told the result was, when the host kept it apart. */
  resultForAssistant?: string;
  /** `result` is a preview; `detailTurn` is where it is read whole from. */
  detailOmitted?: boolean;
  detailTurn?: TranscriptTurnView;
  /** What the host counted from the whole input of an edit or write. */
  diffStats?: { added: number; removed: number };
  /** Tool execution duration in milliseconds, when persisted. */
  durationMs?: number;
  /** Epoch ms when a live tool call first started, for quiet elapsed timers. */
  startedAt?: number;
  /** Persisted child session id linked to a subagent launch call. */
  subagentSessionId?: string;
  /** Original launch card for a continuation in the same transcript. Display only. */
  subagentLaunchId?: string;
  /** Model id recorded for the launched subagent session. */
  subagentModelId?: string;
  /** Human-readable model display name recorded for the launched subagent session. */
  subagentModelDisplayName?: string;
  /** What a subagent the call started did, as the host nested it. */
  subagentItems?: TranscriptItemView[];
  /** A GenerativeUI call's source as it streamed (`GenUIStream`), before its arguments closed. */
  genuiStream?: { source: string; title?: string; format: string };
  /** Bounded argument stream for plan-producing tools before Started gives the complete input. */
  planParameters?: string;
  plan?: TranscriptToolView["plan"];
}

export function summarizeInput(value: unknown, limit = 160): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.length > limit ? `${value.slice(0, limit)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.length} items]`;
  if (typeof value === "object") {
    // Build a bounded preview without `JSON.stringify`-ing multi-kilobyte file
    // contents or nested payloads for every collapsed tool card on mount.
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    let total = 0;
    for (const key of Object.keys(record)) {
      const entry = record[key];
      let rendered: string;
      if (typeof entry === "string") {
        const snippet = entry.length > 80 ? `${entry.slice(0, 80)}…` : entry;
        rendered = `${key}: ${snippet}`;
      } else if (typeof entry === "number" || typeof entry === "boolean") {
        rendered = `${key}: ${entry}`;
      } else if (entry === null || entry === undefined) {
        continue;
      } else if (Array.isArray(entry)) {
        rendered = `${key}: [${entry.length}]`;
      } else {
        rendered = `${key}: {…}`;
      }
      parts.push(rendered);
      total += rendered.length + 2;
      if (total >= limit || parts.length >= 4) break;
    }
    const joined = parts.join(", ");
    return joined.length > limit ? `${joined.slice(0, limit)}…` : joined;
  }
  return "";
}

/** A tool item of the view as a card reads it. */
export function toolCallOf(tool: TranscriptToolView, turn?: TranscriptTurnView): ToolCallView {
  const preview = typeof tool.inputPreview === "string" && tool.inputPreview.trim() ? tool.inputPreview.trim() : "";
  const { name, input } = effectiveToolInvocation(tool.name, tool.input);
  return {
    ...(tool.id ? { id: tool.id } : {}),
    name,
    detail: (name === tool.name ? preview : "") || summarizeInput(input),
    ...(input === undefined || input === null ? {} : { input }),
    ...(tool.status ? { status: tool.status } : {}),
    ...(tool.interruptionReason ? { interruptionReason: tool.interruptionReason } : {}),
    ...(typeof tool.success === "boolean" ? { success: tool.success } : {}),
    ...(tool.error ? { error: tool.error } : {}),
    ...(tool.result === undefined || tool.result === null ? {} : { result: tool.result }),
    ...(tool.resultForAssistant ? { resultForAssistant: tool.resultForAssistant } : {}),
    ...(tool.detailOmitted && turn ? { detailOmitted: true, detailTurn: turn } : {}),
    ...(tool.ptcToolCounts ? { ptcToolCounts: tool.ptcToolCounts } : {}),
    ...(tool.diffStats ? { diffStats: tool.diffStats } : {}),
    ...(tool.plan ? { plan: tool.plan } : {}),
    ...(typeof tool.durationMs === "number" ? { durationMs: tool.durationMs } : {}),
    ...(tool.subagentSessionId ? { subagentSessionId: tool.subagentSessionId } : {}),
    ...(tool.subagentModelId ? { subagentModelId: tool.subagentModelId } : {}),
    ...(tool.subagentModelDisplayName ? { subagentModelDisplayName: tool.subagentModelDisplayName } : {}),
    ...(tool.subagentItems?.length ? { subagentItems: tool.subagentItems } : {}),
  };
}

/** The tool calls a turn made, in order. */
export function toolCallsOf(turn: unknown): ToolCallView[] {
  const view = viewOf(turn);
  if (!view) return [];
  return view.items.flatMap(item => (item.kind === "tool" ? [toolCallOf(item.tool)] : []));
}

/**
 * One non-text process step that folds into a collapsed activity group: a
 * reasoning block or a tool call, kept in chronological order.
 */
export type FoldedProcessItem =
  | {
      kind: "thinking";
      key: string;
      text: string;
      reasoningKind?: "reasoning" | "summary";
      live?: boolean;
      startedAt?: number;
      /** Set for live rounds so collapsed groups read streaming text lazily on expand. */
      roundId?: string;
    }
  | { kind: "tool"; key: string; call: ToolCallView };

export interface FoldedProcessGroup {
  kind: "explore";
  key: string;
  items: FoldedProcessItem[];
  calls: ToolCallView[];
}

/** Consecutive subagent tool cards surfaced directly in the transcript as a card grid. */
export interface SubagentCardGroup {
  kind: "subagents";
  key: string;
  calls: ToolCallView[];
}

const SUBAGENT_CARD_TOOLS = new Set(["task", "agentspawn", "agentfork", "agentsendinput"]);

function isSubagentCardToolName(name: string): boolean {
  return SUBAGENT_CARD_TOOLS.has(normalizeToolName(name));
}

/**
 * One thing a reader sees in a turn, in the order it happened: plain text and
 * subagent card grids render outside a fold; a standalone thinking block stays
 * collapsed as its own single toggle, and other non-text process steps fold into
 * one collapsible group row.
 */
export type TranscriptItem =
  | { kind: "text"; key: string; text: string }
  | Extract<FoldedProcessItem, { kind: "thinking" }>
  | FoldedProcessGroup
  | SubagentCardGroup;

/**
 * The turn's items as the transcript draws them. Keys are the host's item ids,
 * so a re-read never remounts an opened card; a thinking block keeps its
 * turn-plus-index key so its disclosure stays bounded and stable.
 */
export function turnItems(turn: unknown): TranscriptItem[] {
  const view = viewOf(turn);
  if (!view) return [];
  const cached = turnItemsCache.get(view);
  if (cached) return cached;
  const items = readTurnItems(view);
  turnItemsCache.set(view, items);
  return items;
}

/**
 * A turn the host answered is replaced, never edited, so what it draws is read
 * once: a long transcript re-projects on every page of older turns.
 */
const turnItemsCache = new WeakMap<TranscriptTurnView, TranscriptItem[]>();

function readTurnItems(view: TranscriptTurnView): TranscriptItem[] {
  const raw: Array<{ kind: "text"; key: string; text: string } | FoldedProcessItem> = [];
  for (let index = 0; index < view.items.length; index += 1) {
    const item = view.items[index]!;
    if (item.kind === "text") {
      if (!item.text.trim()) continue;
      raw.push({ kind: "text", key: `text:${item.id || `${view.turnId}-${index}`}`, text: item.text });
      continue;
    }
    if (item.kind === "thinking") {
      if (!item.text.trim()) continue;
      raw.push({
        kind: "thinking",
        key: `${view.turnId}|thinking|${index}`,
        text: item.text,
        ...(item.reasoningKind ? { reasoningKind: item.reasoningKind } : {}),
      });
      continue;
    }
    const call = toolCallOf(item.tool, view);
    raw.push({ kind: "tool", key: `tool:${item.tool.id || `${view.turnId}-${index}-${item.tool.name}`}`, call });
  }
  return foldNonTextRuns(raw, (entry): entry is { kind: "text"; key: string; text: string } => entry.kind === "text");
}

/**
 * Universal transcript folding rule shared by settled and live turns:
 * plain text and consecutive subagent calls (`AgentSpawn`, `AgentFork`, `AgentSendInput`,
 * `Task`) render outside a fold. Every other non-text run between them folds
 * together regardless of tool name, outcome, or count — with a lone thinking
 * block staying a single collapsed toggle so it opens in one click instead of two.
 */
export function foldNonTextRuns<TText extends { kind: string }>(
  items: ReadonlyArray<TText | FoldedProcessItem | FoldedProcessGroup | SubagentCardGroup>,
  isText: (item: TText | FoldedProcessItem | FoldedProcessGroup | SubagentCardGroup) => item is TText,
): Array<TText | Extract<FoldedProcessItem, { kind: "thinking" }> | FoldedProcessGroup | SubagentCardGroup> {
  const folded: Array<
    TText | Extract<FoldedProcessItem, { kind: "thinking" }> | FoldedProcessGroup | SubagentCardGroup
  > = [];
  let run: FoldedProcessItem[] = [];
  let subagentRun: Array<Extract<FoldedProcessItem, { kind: "tool" }>> = [];
  const flushRun = () => {
    if (run.length === 0) return;
    if (run.length === 1 && run[0]!.kind === "thinking") {
      folded.push(run[0]!);
    } else {
      const firstTool = run.find(entry => entry.kind === "tool");
      const calls = run.flatMap(entry => (entry.kind === "tool" ? [entry.call] : []));
      folded.push({
        kind: "explore",
        key: `explore:${(firstTool ?? run[0]!).key}`,
        items: run,
        calls,
      });
    }
    run = [];
  };
  const flushSubagents = () => {
    if (subagentRun.length === 0) return;
    folded.push({
      kind: "subagents",
      key: `subagents:${subagentRun[0]!.key}`,
      calls: subagentRun.map(entry => entry.call),
    });
    subagentRun = [];
  };
  const pushItem = (entry: FoldedProcessItem) => {
    if (entry.kind === "tool" && isSubagentCardToolName(entry.call.name)) {
      flushRun();
      subagentRun.push(entry);
      return;
    }
    flushSubagents();
    run.push(entry);
  };
  for (const item of items) {
    if (isText(item)) {
      flushRun();
      flushSubagents();
      folded.push(item);
      continue;
    }
    if (item.kind === "explore") {
      for (const inner of item.items) pushItem(inner);
      continue;
    }
    if (item.kind === "subagents") {
      flushRun();
      item.calls.forEach((call, idx) => {
        subagentRun.push({ kind: "tool", key: `tool:${call.id || `${item.key}-${idx}`}`, call });
      });
      continue;
    }
    pushItem(item);
  }
  flushRun();
  flushSubagents();
  return folded;
}

export interface ActivityCounts {
  reads: number;
  searches: number;
  commands: number;
  edits: number;
  otherTools: number;
  thinkings: number;
  totalTools: number;
}

const READ_TOOL_NAMES = new Set(["read", "readfile", "webfetch", "viewimage"]);
const SEARCH_TOOL_NAMES = new Set(["grep", "glob", "ls", "listdir", "listdirectory", "findfiles", "searchfiles", "codebasesearch", "websearch"]);
const COMMAND_TOOL_NAMES = new Set(["bash", "execcommand", "runcommand", "shell", "exec", "terminal", "writestdin", "execcontrol"]);
const EDIT_TOOL_NAMES = new Set(["edit", "editfile", "multiedit", "strreplace", "strreplaceeditor", "searchreplace", "applypatch", "write", "writefile", "createfile", "delete", "deletefile"]);
const OTHER_STEP_TOOL_NAMES = new Set([
  "skill", "loadskill", "useskill", "invokeskill",
  "todo", "todowrite", "createplan",
  "task", "agentspawn", "agentfork", "agentsendinput",
  "askuserquestion", "submitcodereview", "launchreviewagent",
  "openbitfuncontrol", "controlhub", "worktree", "portforward",
  "generativeui", "genui", "nativeui",
]);

type ToolActivityCategory = Exclude<keyof ActivityCounts, "thinkings" | "totalTools">;

function toolActivityCategory(name: string, input?: unknown): ToolActivityCategory {
  if (name.startsWith("mcp__")) return "otherTools";
  const normalized = normalizeToolName(name);
  if (READ_TOOL_NAMES.has(normalized)) return "reads";
  if (SEARCH_TOOL_NAMES.has(normalized)) return "searches";
  if (COMMAND_TOOL_NAMES.has(normalized)) return "commands";
  if (EDIT_TOOL_NAMES.has(normalized)) return "edits";
  if (OTHER_STEP_TOOL_NAMES.has(normalized)) return "otherTools";
  if (diffOf(input) !== null) return "edits";
  if (commandOf(input)) return "commands";
  return "otherTools";
}

/** Live PTC dispatches have their own rows. History holds their counts on RunCode instead. */
export function activityCounts(items: readonly FoldedProcessItem[]): ActivityCounts {
  const counts: ActivityCounts = {
    reads: 0, searches: 0, commands: 0, edits: 0, otherTools: 0, thinkings: 0, totalTools: 0,
  };
  const parentsWithLiveDispatches = new Set<string>();
  for (const item of items) {
    if (item.kind === "tool" && item.call.ptcParentId) parentsWithLiveDispatches.add(item.call.ptcParentId);
  }
  for (const item of items) {
    if (item.kind === "thinking") {
      counts.thinkings += 1;
      continue;
    }
    const call = item.call;
    if (normalizeToolName(call.name) === "runcode") {
      if (call.id && parentsWithLiveDispatches.has(call.id)) continue;
      const nested = Object.entries(call.ptcToolCounts ?? {});
      if (nested.length === 0) counts.otherTools += 1;
      for (const [name, count] of nested) {
        counts[toolActivityCategory(name)] += count;
      }
    } else {
      // PTC persists dispatches by SDK tool name, so use the same category live.
      counts[toolActivityCategory(call.name, call.ptcParentId ? undefined : call.input)] += 1;
    }
  }
  counts.totalTools = counts.reads + counts.searches + counts.commands + counts.edits + counts.otherTools;
  return counts;
}

/** Why a persisted turn did not finish, when the host recorded it. */
export interface TurnFailure {
  message: string;
  status: string;
  detail?: Record<string, unknown>;
}

export function turnFailureOf(turn: unknown): TurnFailure | null {
  const view = viewOf(turn);
  if (!view) return null;
  const error = (view.error ?? "").trim();
  const failed = view.status === "failed";
  const cancelled = view.status === "cancelled";
  if (!error && !failed && !cancelled) return null;
  return {
    message: error,
    status: failed || (error && !cancelled) ? "failed" : view.status,
    ...(view.errorDetail ? { detail: view.errorDetail } : {}),
  };
}

/** The model the turn's last round ran on, as the host recorded it. */
export function turnEffectiveModel(turn: unknown): string | null {
  return viewOf(turn)?.effectiveModel?.trim() || null;
}

/** The turn's duration in milliseconds, as the host recorded or summed it. */
export function turnDurationMs(turn: unknown): number | null {
  const duration = viewOf(turn)?.durationMs;
  return typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration : null;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * The turn's model timing, as the host recorded it. Tolerates a snake_case
 * record and missing fields; returns `null` when the host carried no timing.
 */
function turnTimingOf(turn: unknown): { ttftMs: number | null; modelTimeMs: number | null } | null {
  const view = viewOf(turn);
  if (!view) return null;
  const record = turn as Record<string, unknown>;
  const timing = (view.timing ?? record.timing) as Record<string, unknown> | undefined;
  if (!timing || typeof timing !== "object") return null;
  // A recorded zero reads as "not measured", never as a real 0ms/0 t/s value.
  const ttftMs = positiveNumber(timing.ttftMs ?? timing.ttft_ms);
  const modelTimeMs = positiveNumber(timing.modelTimeMs ?? timing.model_time_ms);
  if (ttftMs === null && modelTimeMs === null) return null;
  return { ttftMs, modelTimeMs };
}

/** The turn's time to first token in milliseconds, when the host recorded one. */
export function turnTtftMs(turn: unknown): number | null {
  return turnTimingOf(turn)?.ttftMs ?? null;
}

/** The turn's summed model request time in milliseconds, the rate denominator. */
export function turnModelTimeMs(turn: unknown): number | null {
  return turnTimingOf(turn)?.modelTimeMs ?? null;
}

/**
 * The turn's average output rate in tokens per second, or `null` when the host
 * did not report usable output tokens and model time. Mirrors the retired web
 * UI's rule: output tokens divided by the summed model request time.
 */
export function turnOutputRate(turn: unknown): number | null {
  const modelTimeMs = turnModelTimeMs(turn);
  if (modelTimeMs === null) return null;
  const outputTokens = positiveNumber(viewOf(turn)?.tokenUsage?.outputTokens);
  if (outputTokens === null) return null;
  const rate = outputTokens / (modelTimeMs / 1000);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** True when the turn holds any answer, reasoning or tool call. */
export function turnHasAssistantContent(turn: unknown): boolean {
  return (viewOf(turn)?.items.length ?? 0) > 0;
}

/** A checklist item a tool call carries (a todo list or a plan). */
export interface TodoCardItem {
  text: string;
  state: "done" | "active" | "pending";
}

const TODO_LIST_KEYS = ["todos", "plan", "items", "steps", "tasks"];
const TODO_TEXT_KEYS = ["content", "text", "title", "step", "task", "description", "subject"];
const DONE_STATES = new Set(["completed", "complete", "done", "finished", "closed"]);
const ACTIVE_STATES = new Set(["in_progress", "in-progress", "active", "running", "current", "started"]);

/**
 * The checklist a tool call's arguments describe, if they describe one. Tool
 * names differ between agents, so the shape decides: a list of items that each
 * carry text and a state is a checklist wherever it sits in the arguments.
 */
export function todosOf(input: unknown): TodoCardItem[] {
  const lists = findTodoLists(input, 0);
  if (!lists.length) return [];
  // The longest list is the plan; a nested one is usually part of it.
  const list = lists.reduce((best, current) => (current.length > best.length ? current : best), lists[0]);
  return list;
}

function findTodoLists(value: unknown, depth: number): TodoCardItem[][] {
  if (depth > 3 || !value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const found: TodoCardItem[][] = [];
  for (const key of TODO_LIST_KEYS) {
    const candidate = record[key];
    if (!Array.isArray(candidate)) continue;
    const items: TodoCardItem[] = [];
    for (const entry of candidate) {
      const item = todoItemOf(entry);
      if (item) items.push(item);
    }
    if (items.length) found.push(items);
  }
  for (const child of Object.values(record)) {
    if (child && typeof child === "object") found.push(...findTodoLists(child, depth + 1));
  }
  return found;
}

function todoItemOf(entry: unknown): TodoCardItem | null {
  if (typeof entry === "string") return entry.trim() ? { text: entry.trim(), state: "pending" } : null;
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  let text = "";
  for (const key of TODO_TEXT_KEYS) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim()) {
      text = candidate.trim();
      break;
    }
  }
  if (!text) return null;
  const rawState = String(record.status ?? record.state ?? record.progress ?? "").toLowerCase();
  const done =
    record.completed === true ||
    record.done === true ||
    DONE_STATES.has(rawState) ||
    record.checked === true;
  if (done) return { text, state: "done" };
  return { text, state: ACTIVE_STATES.has(rawState) ? "active" : "pending" };
}

/** An edit a tool call makes: a before/after pair, or a patch it was given. */
export type DiffCard = { oldText: string; newText: string } | { patch: string };

const OLD_TEXT_KEYS = ["old_string", "oldString", "old_text", "oldText", "before", "search"];
const NEW_TEXT_KEYS = ["new_string", "newString", "new_text", "newText", "after", "replace"];
const PATCH_KEYS = ["patch", "diff", "unifiedDiff", "unified_diff"];

export function diffOf(input: unknown): DiffCard | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  for (const key of PATCH_KEYS) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.includes("@@")) return { patch: candidate };
  }
  const oldText = firstString(record, OLD_TEXT_KEYS);
  const newText = firstString(record, NEW_TEXT_KEYS);
  if (oldText !== null && newText !== null) return { oldText, newText };
  return null;
}

/** The file a tool call works on, when its arguments name one. */
export function pathOf(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  return firstString(input as Record<string, unknown>, [
    "file_path",
    "filePath",
    "path",
    "file",
    "target_file",
    "targetFile",
  ]);
}

/** The command a tool call runs, when its arguments carry one. */
export function commandOf(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  return firstString(input as Record<string, unknown>, ["command", "cmd", "script", "shell"]);
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate) return candidate;
  }
  return null;
}

const EN_MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const EN_MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const WEEKDAYS_MON_FIRST: Record<AppLocale, ReadonlyArray<string>> = {
  "en-US": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  "zh-CN": ["一", "二", "三", "四", "五", "六", "日"],
  "zh-TW": ["一", "二", "三", "四", "五", "六", "日"],
};

const WEEKDAYS_SUN_FIRST: Record<AppLocale, ReadonlyArray<string>> = {
  "en-US": ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  "zh-CN": ["日", "一", "二", "三", "四", "五", "六"],
  "zh-TW": ["日", "一", "二", "三", "四", "五", "六"],
};

function isCjkLocale(locale: AppLocale): boolean {
  return locale === "zh-CN" || locale === "zh-TW";
}

function toValidDate(value?: number | Date): Date | null {
  if (value === undefined || value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

export function formatTimestamp(value?: number): string {
  if (!value || !Number.isFinite(value)) return "";
  const date = toValidDate(value);
  if (!date) return "";
  const pad = (input: number) => String(input).padStart(2, "0");
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (isCjkLocale(currentLocale())) {
    return `${date.getFullYear()}年${pad(date.getMonth() + 1)}月${pad(date.getDate())}日 ${hhmm}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`;
}

/** Locale-aware calendar date string (e.g. `Nov 19, 2026` or `2026年11月19日`). */
export function formatDate(value?: number | Date): string {
  const date = toValidDate(value);
  if (!date) return "";
  const locale = currentLocale();
  if (isCjkLocale(locale)) {
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${EN_MONTHS_SHORT[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

/** Deterministic 24-hour `HH:mm` clock string. */
export function formatTime(value?: number | Date): string {
  const date = toValidDate(value);
  if (!date) return "";
  const pad = (input: number) => String(input).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Locale-aware relative time for both past (`5m ago` / `5 分钟前`) and future
 * (`in 2h` / `2 小时后`) timestamps, falling back to `formatDate` beyond 14 days.
 */
export function formatRelativeTime(value?: number, nowMs: number = Date.now()): string {
  if (!value || !Number.isFinite(value) || !Number.isFinite(nowMs)) return "";
  const diffMs = value - nowMs;
  const absSec = Math.round(Math.abs(diffMs) / 1000);
  const past = diffMs <= 0;

  if (absSec < 45) return tr("format.justNow");
  if (absSec < 60) {
    return past
      ? tr("format.secondsAgo", { count: absSec })
      : tr("format.inSeconds", { count: absSec });
  }
  const absMin = Math.round(absSec / 60);
  if (absMin < 60) {
    return past
      ? tr("format.minutesAgo", { count: absMin })
      : tr("format.inMinutes", { count: absMin });
  }
  const absHours = Math.round(absMin / 60);
  if (absHours < 24) {
    return past
      ? tr("format.hoursAgo", { count: absHours })
      : tr("format.inHours", { count: absHours });
  }
  const absDays = Math.round(absHours / 24);
  if (absDays <= 14) {
    return past
      ? tr("format.daysAgo", { count: absDays })
      : tr("format.inDays", { count: absDays });
  }
  return formatDate(value);
}

/**
 * Compact English relative age for dense list rows (`1s`, `19m`, `16h`, `1d`,
 * `2w`, `3mo`, `1y`), independent of the active UI locale.
 */
export function formatCompactRelativeTime(value?: number, nowMs: number = Date.now()): string {
  if (!value || !Number.isFinite(value) || !Number.isFinite(nowMs)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - value) / 1000));
  if (diffSec < 60) return `${Math.max(1, diffSec)}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
  if (diffDays < 365) return `${Math.min(11, Math.floor(diffDays / 30))}mo`;
  return `${Math.floor(diffDays / 365)}y`;
}

/**
 * Compact multi-unit duration for turn metadata (`450ms`, `1s`, `1m2s`,
 * `1h2m3s`, `1d2h3m4s`), rounding sub-second boundaries cleanly without decimals.
 */
export function formatCompactDuration(durationMs?: number | null): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) {
    return "";
  }
  const roundedMs = Math.round(durationMs);
  if (roundedMs < 1000) {
    return `${Math.max(1, roundedMs)}ms`;
  }
  const totalSeconds = Math.round(durationMs / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  return [
    days > 0 ? `${days}d` : "",
    hours > 0 ? `${hours}h` : "",
    minutes > 0 ? `${minutes}m` : "",
    seconds > 0 ? `${seconds}s` : "",
  ].join("");
}

/**
 * An output rate as a bare number with up to one decimal ("82.4", "82"), or ""
 * when it is absent or would read as `0.0`, so the footer never shows a fake
 * zero speed. Trailing `.0` is trimmed, matching the retired web UI's
 * `maximumFractionDigits: 1`.
 */
export function formatRate(tokensPerSecond: number | null): string {
  if (tokensPerSecond === null || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return "";
  const rounded = tokensPerSecond.toFixed(1);
  return rounded === "0.0" ? "" : rounded.replace(/\.0$/, "");
}

/**
 * A time to first token as "850ms" or "1.09s" (two decimals, trailing zeros
 * trimmed), or "" when absent. Sub-second latencies stay in milliseconds so a
 * fast first token never reads as a rounded-down "0s".
 */
export function formatTtft(ttftMs: number | null): string {
  if (ttftMs === null || !Number.isFinite(ttftMs) || ttftMs <= 0) return "";
  if (ttftMs < 1000) return `${Math.round(ttftMs)}ms`;
  const seconds = ttftMs / 1000;
  const text = seconds >= 100 ? String(Math.round(seconds)) : seconds.toFixed(2).replace(/\.?0+$/, "");
  return `${text}s`;
}

/**
 * Locale-aware duration formatter following OpenBitFun's carry policy: rounded
 * seconds carry cleanly into minutes, and rounded minutes carry cleanly into
 * hours (never rendering `1h 60m` or `0m 60s`).
 */
export function formatDuration(durationMs?: number | null): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return "";
  }
  if (durationMs < 1000) {
    return tr("format.durationMs", { count: Math.round(durationMs) });
  }
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) {
    return tr("format.durationSec", { count: totalSeconds });
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return remSeconds === 0
      ? tr("format.durationMin", { count: totalMinutes })
      : tr("format.durationMinSec", { minutes: totalMinutes, seconds: remSeconds });
  }
  const roundedTotalMinutes = Math.round(totalSeconds / 60);
  const hours = Math.floor(roundedTotalMinutes / 60);
  const remMinutes = roundedTotalMinutes % 60;
  return remMinutes === 0
    ? tr("format.durationHour", { count: hours })
    : tr("format.durationHourMin", { hours, minutes: remMinutes });
}

/** Locale-aware month/year heading for calendar widgets (`November 2026` / `2026年11月`). */
export function formatMonthYear(year: number, monthIndex0: number): string {
  const safeIndex = ((monthIndex0 % 12) + 12) % 12;
  const locale = currentLocale();
  const month = isCjkLocale(locale) ? `${safeIndex + 1}月` : EN_MONTHS_LONG[safeIndex];
  return tr("format.monthYear", { year, month });
}

/** Short weekday column labels in the active locale. */
export function weekdayShortLabels(mondayFirst = true, includeWeekPrefix = false): ReadonlyArray<string> {
  const locale = currentLocale();
  const labels = mondayFirst ? WEEKDAYS_MON_FIRST[locale] : WEEKDAYS_SUN_FIRST[locale];
  if (!includeWeekPrefix || !isCjkLocale(locale)) return labels;
  const prefix = locale === "zh-TW" ? "週" : "周";
  return labels.map(label => prefix + label);
}

/** Abbreviated month names for calendar axes. */
export function monthShortLabel(monthIndex: number): string {
  const abbreviated = EN_MONTHS_SHORT[monthIndex];
  if (!abbreviated) return "";
  return isCjkLocale(currentLocale()) ? `${monthIndex + 1}月` : abbreviated;
}

/**
 * Formats a count with thousands grouping and resolves the singular/plural
 * message key in the active locale (reactive via `tr(...)`).
 */
export function formatPlural(count: number, oneKey: MessageKey, otherKey: MessageKey): string {
  const formatted = formatCount(count) || "0";
  return tr(count === 1 ? oneKey : otherKey, { count: formatted });
}

export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

export function extensionOf(path: string): string {
  const name = basename(path);
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index + 1).toLowerCase() : "";
}

/** A byte count in the unit a person would say it in. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);

/** Whether the preview panel should render the file as Markdown. */
export function isMarkdownFile(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(extensionOf(path));
}

/**
 * A count with thousands separators aligned with `locales.json` (`,` grouping
 * across `en-US`, `zh-CN`, and `zh-TW`), keeping rendering deterministic across
 * host runtimes.
 */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "";
  // Read `currentLocale()` lightly so reactive callers follow locale contract.
  void currentLocale();
  const rounded = Math.round(value);
  const digits = String(Math.abs(rounded));
  let grouped = "";
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) grouped += ",";
    grouped += digits[index];
  }
  return rounded < 0 ? `-${grouped}` : grouped;
}

/** A token count a reader can take in at a glance: 1200 → `1.2K`. */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) {
    const scaled = value / 1000;
    return `${scaled >= 100 ? Math.round(scaled) : scaled.toFixed(1)}K`;
  }
  const scaled = value / 1_000_000;
  return `${scaled >= 100 ? Math.round(scaled) : scaled.toFixed(1)}M`;
}

/** A 0..1 ratio as a percentage, or `null` when there is nothing to divide. */
export function formatPercent(ratio: number | null, digits = 0): string {
  if (ratio === null || !Number.isFinite(ratio)) return "";
  return `${(ratio * 100).toFixed(digits)}%`;
}

/** The date part of an ISO timestamp, for a trend bucket label. */
export function formatBucket(iso: string, hourly: boolean): string {
  if (!iso) return "";
  const date = toValidDate(new Date(iso));
  if (!date) return iso;
  const pad = (input: number) => String(input).padStart(2, "0");
  if (isCjkLocale(currentLocale())) {
    const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
    return hourly ? `${monthDay} ${pad(date.getHours())}:00` : monthDay;
  }
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return hourly ? `${monthDay} ${pad(date.getHours())}:00` : monthDay;
}


/** A settled reply longer than this many characters opens as a preview. */
export const LARGE_MARKDOWN_CHARS = 12_000;

/**
 * Where to cut a long markdown reply for its preview: prefers the last blank
 * line before `budget` outside a code fence; if none exists (e.g. a giant code
 * block, table, or log dump without blank lines), falls back to the last line
 * break before `budget` (or `budget` itself) so oversized text never bypasses
 * preview truncation and stalls native TextView layout.
 */
export function markdownPreviewCut(text: string, budget = 4_000): number {
  if (text.length <= budget) return text.length;
  let inFence = false;
  let lastSafe = -1;
  let lastNewline = -1;
  let index = 0;
  while (index < text.length && index <= budget) {
    const lineEnd = text.indexOf("\n", index);
    const end = lineEnd === -1 ? text.length : lineEnd;
    if (end <= budget && end > 0) lastNewline = end;
    const line = text.slice(index, end);
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence && line.trim() === "" && index > 0) lastSafe = index;
    index = end + 1;
  }
  if (lastSafe > 0) return lastSafe;
  if (lastNewline > 0) return lastNewline;
  return budget;
}

/**
 * Slices a markdown reply to `cut` and closes any unclosed code fence left
 * open by a hard preview cut, so native Markdown parsing stays balanced.
 */
export function markdownPreviewSlice(text: string, cut: number): string {
  const slice = text.slice(0, cut);
  let openFence: string | null = null;
  let index = 0;
  while (index < slice.length) {
    const lineEnd = slice.indexOf("\n", index);
    const end = lineEnd === -1 ? slice.length : lineEnd;
    const match = /^\s*(```+|~~~+)/.exec(slice.slice(index, end));
    if (match) {
      const marker = match[1]!;
      if (openFence === null) openFence = marker;
      else if (marker[0] === openFence[0] && marker.length >= openFence.length) openFence = null;
    }
    if (lineEnd === -1) break;
    index = lineEnd + 1;
  }
  return openFence ? `${slice}\n${openFence}` : slice;
}

/** Count line feeds without allocating substrings. Clamped previews can stop early. */
export function lineCountOf(text: string, limit = Infinity): number {
  if (!text) return 0;
  let count = 1;
  let start = 0;
  while (count < limit) {
    const end = text.indexOf("\n", start);
    if (end < 0) break;
    start = end + 1;
    count++;
  }
  return count;
}

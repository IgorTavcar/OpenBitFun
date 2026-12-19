// Shared live tool projection for foreground, background and ephemeral sessions.

import { basename, summarizeInput, type ToolCallView } from "./format";
import { appendPlanParameters, isPlanWritingTool } from "./planToolArtifact";
import { effectiveToolInvocation, normalizeToolName, reviewProgressTool, toolInputRecord } from "./toolPresentation";

export interface LiveToolItem {
  toolId: string;
  toolName: string;
  effectiveToolName?: string;
  status: "queued" | "waiting" | "running" | "confirmation" | "completed" | "failed" | "cancelled" | "rejected";
  input?: unknown;
  planParameters?: string;
  /** Bounded partial JSON argument stream kept while `ParamsPartial` fragments arrive. */
  partialParams?: string;
  /** Keep a closed caption across queueing and the handoff to execution. */
  streamedActivityLabel?: string;
  /** True while tool arguments are still streaming (`EarlyDetected` / `ParamsPartial`). */
  streamingParams?: boolean;
  detail: string;
  progressMessage?: string;
  error?: string;
  durationMs?: number;
  /** Epoch ms when the tool call first appeared, used for quiet live elapsed timers. */
  startedAt?: number;
  /** The tool's `Completed` result payload, drawn in the expanded card. */
  result?: unknown;
  /** The text the model was given back, when the host reports it apart from `result`. */
  resultForAssistant?: string;
  /** A GenerativeUI call's OpenUI source so far, from `GenUIStream` deltas. */
  genuiStream?: { source: string; title?: string; format: string; seq: number };
  /**
   * How much of the round's answer text had arrived when the tool first appeared.
   * The transcript cuts the round's text at this offset, so text written before a
   * tool call stays above its card and text written after it stays below.
   */
  textOffset?: number;
}

export function liveToolToCallView(tool: LiveToolItem): ToolCallView {
  // The pipeline identifies a PTC dispatch as <RunCode id>:nested:<operation id>.
  const nested = tool.toolId.lastIndexOf(":nested:");
  return {
    ...(nested > 0 ? { ptcParentId: tool.toolId.slice(0, nested) } : {}),
    id: tool.toolId,
    name: tool.effectiveToolName || tool.toolName,
    detail: tool.progressMessage || tool.detail,
    ...(tool.input !== undefined ? { input: tool.input } : {}),
    ...(tool.streamingParams ? { streamingParams: true } : {}),
    ...(tool.partialParams ? { partialParams: tool.partialParams } : {}),
    ...(tool.streamedActivityLabel ? { streamedActivityLabel: tool.streamedActivityLabel } : {}),
    ...(tool.planParameters ? { planParameters: tool.planParameters } : {}),
    status: tool.status,
    ...(tool.error ? { error: tool.error } : {}),
    ...(tool.result !== undefined ? { result: tool.result } : {}),
    ...(tool.resultForAssistant ? { resultForAssistant: tool.resultForAssistant } : {}),
    ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
    ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
    ...(tool.genuiStream
      ? {
          genuiStream: {
            source: tool.genuiStream.source,
            format: tool.genuiStream.format,
            ...(tool.genuiStream.title ? { title: tool.genuiStream.title } : {}),
          },
        }
      : {}),
  };
}

export interface LiveRoundMeta {
  roundId: string;
  roundIndex: number;
  attemptId?: string;
  effectiveModelName?: string;
  reasoningKind?: "reasoning" | "summary";
  /** First observed thinking chunk (epoch ms), or null for a replay with no known start. */
  thinkingStartedAt?: number | null;
  thinkingEnded?: boolean;
  tools: LiveToolItem[];
  reviewTools?: ReadonlyMap<string, ToolCallView>;
  completed: boolean;
  durationMs?: number;
}

export type StepStartTime = (roundId: string, attemptId?: string, toolId?: string) => number | undefined;

/** Snapshot events have no wall time. Reuse starts observed during this turn when available. */
export function replayStepStartTime(rounds: readonly LiveRoundMeta[]): StepStartTime {
  const byRound = new Map(rounds.map(round => [round.roundId, {
    attemptId: round.attemptId,
    thinking: round.thinkingStartedAt,
    tools: new Map(round.tools.map(tool => [tool.toolId, tool.startedAt])),
  }]));
  return (roundId, attemptId, toolId) => {
    const round = byRound.get(roundId);
    if (!round || (attemptId && round.attemptId && round.attemptId !== attemptId)) return undefined;
    return toolId === undefined ? round.thinking ?? undefined : round.tools.get(toolId);
  };
}

const MAX_PARTIAL_PARAM_BUFFER = 8192;

// Read only a *closed* leading JSON string. Never promote a nested key, code
// sample, or half-written word to the header. Started supplies the full input.
function leadingActivityLabel(buffer: string): string | undefined {
  const match = /^\s*\{\s*"activity_label"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(buffer.slice(0, 512));
  if (!match) return undefined;
  try {
    return JSON.parse(match[1]) as string;
  } catch {
    return undefined;
  }
}

const EXEC_PARTIAL_NAMES = new Set([
  "bash", "execcommand", "runcode", "runcommand", "shell", "exec", "terminal", "writestdin",
]);
const FILE_PARTIAL_NAMES = new Set([
  "read", "readfile", "write", "writefile", "createfile", "edit", "editfile",
  "multiedit", "strreplace", "strreplaceeditor", "searchreplace", "applypatch",
  "delete", "deletefile", "viewimage", "generateimage", "analyzeimage",
]);
const SEARCH_PARTIAL_NAMES = new Set(["grep", "searchfiles", "codebasesearch", "glob", "findfiles"]);
const LS_PARTIAL_NAMES = new Set(["ls", "listdir", "listdirectory"]);
const TASK_PARTIAL_NAMES = new Set(["task", "agentspawn", "agentfork", "agentsendinput"]);
const SKILL_PARTIAL_NAMES = new Set(["skill", "loadskill", "useskill", "invokeskill"]);

function cleanSingleLine(value: string, limit = 160): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

function summarizeLiveInput(value: unknown, limit = 160): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return cleanSingleLine(value, limit);
  return cleanSingleLine(summarizeInput(value, limit), limit);
}

function appendPartialParams(previous: string, fragment: string): string {
  if (!fragment) return previous;
  const trimmed = fragment.trimStart();
  if (previous && trimmed.startsWith("{") && fragment.length <= MAX_PARTIAL_PARAM_BUFFER) {
    const parsed = toolInputRecord(fragment);
    if (Object.keys(parsed).length > 0) return fragment;
  }
  if (previous.length >= MAX_PARTIAL_PARAM_BUFFER) return previous;
  return previous + fragment.slice(0, MAX_PARTIAL_PARAM_BUFFER - previous.length);
}

/** Extracts a decoded JSON string value prefix from an in-flight partial JSON buffer. */
function pendingJsonString(buffer: string, field: string, requireClosed = false): string {
  if (!buffer) return "";
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\(?:u[0-9a-fA-F]{4}|["\\\\/bfnrt])|[^"\\\\])*)`).exec(buffer);
  if (!match || (requireClosed && buffer[match.index + match[0].length] !== '"')) return "";
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return "";
  }
}

function partialFieldsForTool(toolName: string): { fields: readonly string[]; basenameOnly?: boolean } {
  const normalized = normalizeToolName(toolName);
  if (EXEC_PARTIAL_NAMES.has(normalized)) {
    return { fields: ["command", "cmd", "script", "shell", "description", "code"] };
  }
  if (FILE_PARTIAL_NAMES.has(normalized)) {
    return {
      fields: ["file_path", "filePath", "path", "file", "target_file", "targetFile", "image_path"],
      basenameOnly: true,
    };
  }
  if (SEARCH_PARTIAL_NAMES.has(normalized)) {
    return { fields: ["pattern", "query", "search_pattern", "glob_pattern", "file_pattern", "regex", "text"] };
  }
  if (LS_PARTIAL_NAMES.has(normalized)) {
    return { fields: ["path", "target_directory", "directory"] };
  }
  if (normalized === "websearch") {
    return { fields: ["query", "search_term"] };
  }
  if (normalized === "webfetch") {
    return { fields: ["url"] };
  }
  if (TASK_PARTIAL_NAMES.has(normalized)) {
    return { fields: ["agent_type", "agentType", "description", "subagent_type", "subagentType", "prompt"] };
  }
  if (SKILL_PARTIAL_NAMES.has(normalized)) {
    return { fields: ["skill", "command", "skill_name", "skillName", "name"] };
  }
  if (normalized === "askuserquestion") {
    return { fields: ["header", "question"] };
  }
  return {
    fields: ["description", "title", "query", "path", "file_path", "url", "command", "cmd", "name", "action"],
  };
}

/**
 * Extracts a stable, human-readable one-line target from accumulated `ParamsPartial`
 * JSON chunks so streaming tool cards resolve to real semantic fields instead of
 * flashing raw JSON syntax or mid-string delta fragments.
 */
export function extractPartialToolDetail(toolName: string, buffer: string): string {
  if (!buffer) return "";
  const { fields, basenameOnly } = partialFieldsForTool(toolName);
  const parsed = buffer.trimStart().startsWith("{") ? toolInputRecord(buffer) : {};
  for (const field of fields) {
    const raw =
      typeof parsed[field] === "string" && parsed[field]
        ? (parsed[field] as string)
        : pendingJsonString(buffer, field);
    if (!raw) continue;
    const candidate = field === "prompt" ? (raw.split(/\r?\n/)[0] ?? "") : raw;
    const cleaned = cleanSingleLine(candidate, field === "prompt" ? 80 : 160);
    if (!cleaned) continue;
    return basenameOnly ? basename(cleaned) : cleaned;
  }
  return "";
}

export function applyToolEvent<T extends LiveRoundMeta>(
  round: T,
  rawToolEvent: Record<string, unknown>,
  textOffset = 0,
  startTime: StepStartTime = Date.now,
): T {
  const eventType = String(rawToolEvent.event_type ?? rawToolEvent.eventType ?? "");
  const toolId = String(rawToolEvent.tool_id ?? rawToolEvent.toolId ?? "");
  const toolName = String(rawToolEvent.tool_name ?? rawToolEvent.toolName ?? "");
  const effectiveToolName =
    typeof rawToolEvent.effective_tool_name === "string"
      ? rawToolEvent.effective_tool_name
      : typeof rawToolEvent.effectiveToolName === "string"
        ? rawToolEvent.effectiveToolName
        : undefined;
  if (!toolId && !toolName) return round;

  const key = toolId || toolName;
  const existingIdx = round.tools.findIndex(item => item.toolId === key);
  const existing: LiveToolItem =
    existingIdx >= 0
      ? round.tools[existingIdx]
      : {
          toolId: key,
          toolName: effectiveToolName || toolName || "tool",
          ...(effectiveToolName ? { effectiveToolName } : {}),
          status: "running",
          detail: "",
          startedAt: startTime(round.roundId, round.attemptId, key),
          textOffset,
        };

  const identity = effectiveToolInvocation(toolName, rawToolEvent.params);
  const target = effectiveToolName ?? (identity.name !== toolName ? identity.name : existing.effectiveToolName);
  let next: LiveToolItem = {
    ...existing,
    ...(target || toolName ? { toolName: target || toolName } : {}),
    ...(target ? { effectiveToolName: target } : {}),
  };

  switch (eventType) {
    case "EarlyDetected":
    case "ParamsPartial": {
      const nextStatus = existing.status === "completed" ? "completed" : "running";
      const fragment = typeof rawToolEvent.params === "string" ? rawToolEvent.params : "";
      const partialParams = fragment
        ? appendPartialParams(existing.partialParams ?? "", fragment)
        : existing.partialParams;
      const effectiveName = next.effectiveToolName || next.toolName;
      const extractedDetail = partialParams
        ? extractPartialToolDetail(effectiveName, partialParams)
        : "";
      const nextDetail =
        extractedDetail ||
        (rawToolEvent.params && typeof rawToolEvent.params === "object"
          ? summarizeLiveInput(rawToolEvent.params)
          : next.detail);
      let partialInput = existing.input;
      if (partialParams && TASK_PARTIAL_NAMES.has(normalizeToolName(effectiveName))) {
        const parsed: Record<string, string> = {};
        for (const field of ["agent_id", "agent_type", "subagent_type", "model_id", "description"]) {
          // A prefix can be another worker's complete alias or ACP client id.
          const val = pendingJsonString(partialParams, field, field === "agent_id" || field.endsWith("_type"));
          if (val) parsed[field] = val;
        }
        if (Object.keys(parsed).length > 0) partialInput = parsed;
      }
      const planParameters = eventType === "ParamsPartial" && typeof rawToolEvent.params === "string"
        && isPlanWritingTool(next.toolName) && existing.status === "running" && existing.input === undefined
        ? appendPlanParameters(existing.planParameters ?? "", rawToolEvent.params)
        : existing.planParameters;
      const streamingParams = existing.status !== "completed";
      if (
        existingIdx >= 0 &&
        nextStatus === existing.status &&
        nextDetail === existing.detail &&
        partialParams === existing.partialParams &&
        streamingParams === existing.streamingParams &&
        planParameters === existing.planParameters &&
        next.toolName === existing.toolName &&
        next.effectiveToolName === existing.effectiveToolName
      ) {
        return round;
      }
      next = {
        ...next,
        status: nextStatus,
        detail: nextDetail,
        partialParams,
        streamedActivityLabel: existing.streamedActivityLabel ?? (partialParams ? leadingActivityLabel(partialParams) : undefined),
        streamingParams,
        ...(partialInput !== undefined ? { input: partialInput } : {}),
        planParameters,
      };
      break;
    }
    case "GenUIStream": {
      // The decoded OpenUI source of a GenerativeUI call, delta by delta; `reset`
      // starts the source over (a new message), `seq` drops a repeated delta.
      const seq = typeof rawToolEvent.seq === "number" ? rawToolEvent.seq : -1;
      const previous = existing.genuiStream;
      if (previous && !rawToolEvent.reset && seq >= 0 && seq <= previous.seq) return round;
      const text = typeof rawToolEvent.text === "string" ? rawToolEvent.text : "";
      const title = typeof rawToolEvent.title === "string" && rawToolEvent.title ? rawToolEvent.title : previous?.title;
      next = {
        ...next,
        status: existing.status === "completed" ? "completed" : "running",
        genuiStream: {
          source: rawToolEvent.reset || !previous ? text : previous.source + text,
          format: typeof rawToolEvent.format === "string" ? rawToolEvent.format : "openui-lang",
          seq,
          ...(title ? { title } : {}),
        },
      };
      break;
    }
    case "Queued":
      next = { ...next, status: "queued" };
      break;
    case "Waiting":
      next = { ...next, status: "waiting" };
      break;
    case "Started":
      next = {
        ...next,
        status: "running",
        partialParams: undefined,
        streamingParams: false,
        planParameters: undefined,
        ...(identity.input !== undefined
          ? { input: identity.input, detail: summarizeLiveInput(identity.input) }
          : {}),
      };
      break;
    case "Progress":
      next = {
        ...next,
        status: "running",
        ...(typeof rawToolEvent.message === "string"
          ? { progressMessage: rawToolEvent.message }
          : {}),
      };
      break;
    case "ConfirmationNeeded":
      next = {
        ...next,
        status: "confirmation",
        partialParams: undefined,
        streamingParams: false,
        planParameters: undefined,
        ...(identity.input !== undefined
          ? { input: identity.input, detail: summarizeLiveInput(identity.input) }
          : {}),
      };
      break;
    case "Confirmed":
      next = { ...next, status: "running" };
      break;
    case "Rejected":
    case "Cancelled":
      next = {
        ...next,
        status: eventType === "Rejected" ? "rejected" : "cancelled",
        partialParams: undefined,
        streamingParams: false,
        ...(typeof rawToolEvent.reason === "string" ? { error: rawToolEvent.reason } : {}),
      };
      break;
    case "Completed": {
      const resultForAssistant =
        rawToolEvent.result_for_assistant ?? rawToolEvent.resultForAssistant;
      next = {
        ...next,
        status: "completed",
        partialParams: undefined,
        streamingParams: false,
        ...(rawToolEvent.result !== undefined ? { result: rawToolEvent.result } : {}),
        ...(typeof resultForAssistant === "string" && resultForAssistant
          ? { resultForAssistant }
          : {}),
        ...(typeof rawToolEvent.duration_ms === "number"
          ? { durationMs: rawToolEvent.duration_ms }
          : {}),
      };
      break;
    }
    case "Failed":
      next = {
        ...next,
        status: "failed",
        partialParams: undefined,
        streamingParams: false,
        ...(typeof rawToolEvent.error === "string" ? { error: rawToolEvent.error } : {}),
        ...(typeof rawToolEvent.duration_ms === "number"
          ? { durationMs: rawToolEvent.duration_ms }
          : {}),
      };
      break;
    default:
      return round;
  }

  const tools =
    existingIdx >= 0
      ? round.tools.map((item, idx) => (idx === existingIdx ? next : item))
      : [...round.tools, next];
  const wasReviewTool = round.reviewTools?.has(key) ?? false;
  const name = next.effectiveToolName || next.toolName;
  const sameInvocation = existingIdx >= 0 && next.input === existing.input &&
    name === (existing.effectiveToolName || existing.toolName);
  const isReviewTool = sameInvocation ? wasReviewTool : reviewProgressTool(name, next.input) !== null;
  if (!isReviewTool && !wasReviewTool) return { ...round, tools };
  const reviewTools = new Map(round.reviewTools);
  if (isReviewTool) reviewTools.set(key, liveToolToCallView(next));
  else reviewTools.delete(key);
  return { ...round, tools, reviewTools: reviewTools.size ? reviewTools : undefined };
}

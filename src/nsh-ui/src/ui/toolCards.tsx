/**
 * Per-tool transcript cards, the NSH counterpart of the desktop's
 * `flow_chat/tool-cards` registry. A tool call resolves to one `ToolKind` by its
 * name (MCP tools by their `mcp__server__tool` prefix, then the shape of their
 * arguments), and the kind decides three things: the localized verb title
 * ("Read", "Ran", "Edited"), the one-line target beside it, and what the expanded
 * card shows. Expanded cards show the tool result, a structured presentation of
 * that result, or its error.
 *
 * The shared frame renders ambient records and prominent cards with the design
 * system’s conversation rhythm. Tool-specific bodies mount only when opened.
 */

import { McpAppLauncher } from "./sessionExtras"; // wave22-p5
import { batch, cleanup, computed, effect, Image, List, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import type { ContextMenuEvent, JSX, Signal, ViewRef, ViewStyle } from "nsh";
import { DiffView } from "nsh/base";
import { codeReviewReport } from "../codeReviewReport";
import { isRemoteWorkspace } from "../shared/workspaceUtils";
import { sessionFileTarget, showSessionFileMenu, type SessionLinkContext } from "./sessionFileLinks";
import { fleetActive } from "../bridge";
import { sessionToolImagePreview, type AttachmentPreviewOwner } from "../attachmentStore";
import { computerActionLabel, computerActionTarget, computerReceiptLabel } from "../computerUsePresentation";
import { fleetDeviceById } from "../fleetStore";
import { detailedToolCall, loadToolDetail, toolDetailState } from "../toolDetailStore";
import {
  activityCounts,
  basename,
  commandOf,
  toolCallOf,
  diffOf,
  formatDuration,
  formatPlural,
  lineCountOf,
  pathOf,
  todosOf,
  type FoldedProcessItem,
  type ToolCallView,
} from "../format";
import { tr, type MessageKey } from "../i18n";
import { addReviewNote, editingReviewNote, patchLineNumber, removeReviewNote, reviewNotesFor, updateReviewNote, type ReviewNote } from "../reviewStore";
import { openSessionFileLink } from "../fileOpenAction";
import { activeSessionDevice, activeSessionId, activeSessionKey, activeWorkspace, deviceContext, selectSession, sessionKey } from "../state";
import { FlowDisclosureRow, FlowRowIconSlot, flowTranscriptRowStyle } from "../../../../design-system/packages/nsh-ui/src/conversation";
import { compactLayout, controlHeight, designControlColors, fontMono, layout, palette, radii, space, textLineHeight, textSize, tintedInk, uiFontWeight } from "../theme";
import { normalizeToolName, toolAwaitsApproval, toolInputRecord } from "../toolPresentation";
import { ToolCardFrame, toolCardHeaderHeight, toolCardMetrics } from "./ToolCardFrame";
import { CodeReviewReport } from "./CodeReviewReport";
import { ReviewCoverageRetry } from "./ReviewCoverageRetry";
import { ReviewRemediation } from "./ReviewRemediation";
import type { ReviewTarget } from "../reviewStore";
import { stateColor } from "./fleet";
import { copyTextToClipboard, pushToast } from "./overlays";
import { Icon, type IconName } from "./icons";
import { openImageLightboxFromRef } from "./ImageLightbox";
import {
  canonicalVisualizePath,
  createDiffViewStyles,
  extractVisualizeDirectives,
  hasVisualizeDirective,
  inferCodeLanguage,
  stripVisualizeDirectives,
} from "./markdown";
import {
  type ActivityCaption,
  ActiveFlowText,
  ActivityFlowText,
  BrandSpinner,
  ElapsedDurationText,
  MOTION_DURATION,
  MorphSlot,
  SmoothDisclosure,
  pressTransition,
  rotatingChevronStyle,
  tactileActiveStyle,
  desktopWheelLineHeight,
} from "./motion";
import { resolveTooltip, Button, IconButton, InlineBanner, InputBox, StatusDot, focusRingStyle } from "./primitives";

export type ToolRunState = "completed" | "running" | "failed" | "cancelled" | "confirmation";

export type ToolKind =
  | "exec"
  | "read"
  | "write"
  | "edit"
  | "delete"
  | "grep"
  | "glob"
  | "ls"
  | "websearch"
  | "webfetch"
  | "todo"
  | "task"
  | "question"
  | "review"
  | "image"
  | "computer"
  | "skill"
  | "mcp"
  | "generic";

const KIND_BY_NAME: Record<string, ToolKind> = {
  bash: "exec",
  execcommand: "exec",
  runcode: "exec",
  runcommand: "exec",
  shell: "exec",
  exec: "exec",
  terminal: "exec",
  writestdin: "exec",
  read: "read",
  readfile: "read",
  write: "write",
  writefile: "write",
  createfile: "write",
  edit: "edit",
  editfile: "edit",
  multiedit: "edit",
  strreplace: "edit",
  strreplaceeditor: "edit",
  searchreplace: "edit",
  applypatch: "edit",
  delete: "delete",
  deletefile: "delete",
  grep: "grep",
  searchfiles: "grep",
  codebasesearch: "grep",
  glob: "glob",
  findfiles: "glob",
  ls: "ls",
  listdir: "ls",
  listdirectory: "ls",
  websearch: "websearch",
  webfetch: "webfetch",
  todowrite: "todo",
  todo: "todo",
  createplan: "todo",
  task: "task",
  agentspawn: "task",
  agentfork: "task",
  agentsendinput: "task",
  askuserquestion: "question",
  submitcodereview: "review",
  viewimage: "image",
  generateimage: "image",
  analyzeimage: "image",
  computeruse: "computer",
  skill: "skill",
  loadskill: "skill",
  useskill: "skill",
  invokeskill: "skill",
};

/** `mcp__server__tool` → `{ server, tool }`, the desktop's own split. */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const index = rest.indexOf("__");
  if (index <= 0 || index >= rest.length - 2) return null;
  return { server: rest.slice(0, index), tool: rest.slice(index + 2) };
}

export function toolKindOf(call: ToolCallView): ToolKind {
  if (call.name.startsWith("mcp__")) return "mcp";
  const normalized = normalizeToolName(call.name);
  const known = Object.hasOwn(KIND_BY_NAME, normalized) ? KIND_BY_NAME[normalized] : undefined;
  if (known) return known;
  if (todosOf(call.input).length > 0) return "todo";
  if (diffOf(call.input) !== null) return "edit";
  if (commandOf(call.input)) return "exec";
  return "generic";
}

const VERB_KEYS: Record<Exclude<ToolKind, "mcp" | "generic" | "skill" | "computer">, { done: MessageKey; running: MessageKey }> = {
  exec: { done: "chat.tool.exec.done", running: "chat.tool.exec.running" },
  read: { done: "chat.tool.read.done", running: "chat.tool.read.running" },
  write: { done: "chat.tool.write.done", running: "chat.tool.write.running" },
  edit: { done: "chat.tool.edit.done", running: "chat.tool.edit.running" },
  delete: { done: "chat.tool.delete.done", running: "chat.tool.delete.running" },
  grep: { done: "chat.tool.grep.done", running: "chat.tool.grep.running" },
  glob: { done: "chat.tool.glob.done", running: "chat.tool.glob.running" },
  ls: { done: "chat.tool.ls.done", running: "chat.tool.ls.running" },
  websearch: { done: "chat.tool.websearch.done", running: "chat.tool.websearch.running" },
  webfetch: { done: "chat.tool.webfetch.done", running: "chat.tool.webfetch.running" },
  todo: { done: "chat.tool.todo.done", running: "chat.tool.todo.running" },
  task: { done: "chat.tool.task.done", running: "chat.tool.task.running" },
  question: { done: "chat.tool.question.done", running: "chat.tool.question.running" },
  review: { done: "chat.review.report", running: "chat.review.submitting" },
  image: { done: "chat.tool.image.done", running: "chat.tool.image.running" },
};

const ICON_BY_KIND: Record<ToolKind, IconName> = {
  exec: "terminal",
  read: "file-text",
  write: "file-code",
  edit: "edit",
  delete: "trash",
  grep: "search",
  glob: "search",
  ls: "folder-open",
  websearch: "globe",
  webfetch: "link",
  todo: "check-circle",
  task: "agent",
  question: "help-circle",
  review: "shield",
  image: "image",
  computer: "monitor",
  skill: "sparkles",
  mcp: "plug",
  generic: "wrench",
};

const inputRecord = (call: ToolCallView): Record<string, unknown> => toolInputRecord(call.input);

function firstStringOf(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function firstNumberOf(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function resultRecord(result: unknown): Record<string, unknown> | null {
  if (result && typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
  if (typeof result === "string") {
    const trimmed = result.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

const MAX_RESULT_CHARS = 24_000;

/** The result as a reader wants it: the text it carries, or its JSON. */
export function resultTextOf(call: ToolCallView): string {
  const result = call.result;
  let text = "";
  if (typeof result === "string") {
    text = result;
  } else if (result !== undefined && result !== null) {
    const record = resultRecord(result);
    const direct = record
      ? firstStringOf(record, ["output", "content", "text", "stdout", "result", "summary", "message"])
      : "";
    if (direct) {
      const stderr = record ? firstStringOf(record, ["stderr"]) : "";
      text = stderr && direct !== stderr ? `${direct}\n${stderr}` : direct;
    } else {
      try {
        text = JSON.stringify(result, null, 2) ?? "";
      } catch {
        text = String(result);
      }
    }
  }
  if (!text && call.resultForAssistant) text = call.resultForAssistant;
  text = stripVisualizeDirectives(text);
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…` : text;
}

/** Extracts any inline visualization figure references emitted by a tool result. */
const SESSION_FIGURE_TOOLS = new Set(["write", "edit"]);

export function visualizationFiguresOf(call: ToolCallView): Array<{ path: string; slug: string; title?: string }> {
  const figures: Array<{ path: string; slug: string; title?: string }> = [];
  const seen = new Set<string>();
  const ownsSessionFigure = SESSION_FIGURE_TOOLS.has(normalizeToolName(call.name));
  const add = (path: string, title?: string) => {
    const trimmed = canonicalVisualizePath(path.trim());
    // Session-scoped visualize revisions are projected by the transcript's
    // published-figure row. Keeping the Write/Edit result reference here too
    // mounts a second card before or alongside that canonical figure.
    if (ownsSessionFigure && trimmed.startsWith("openbitfun://current-session/artifacts/visualizations/v2/")) return;
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    const base = trimmed.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? trimmed;
    const slug = base.replace(/\.html?$/i, "") || "figure";
    figures.push({ path: trimmed, slug, ...(title ? { title } : {}) });
  };
  const scanText = (raw: string | undefined) => {
    if (!raw || !hasVisualizeDirective(raw)) return;
    for (const fig of extractVisualizeDirectives(raw).figures) add(fig.path, fig.title);
  };
  if (typeof call.result === "string") scanText(call.result);
  scanText(call.resultForAssistant);
  const record = resultRecord(call.result);
  if (record) {
    for (const key of ["output", "content", "text", "stdout", "result", "summary", "message"]) {
      const value = record[key];
      if (typeof value === "string") scanText(value);
    }
    const uri = firstStringOf(record, ["uri", "figure_uri", "figureUri"]);
    if (uri && uri.includes("artifacts/visualizations/")) add(uri, firstStringOf(record, ["title"]) || undefined);
  }
  const inputPath = pathOf(inputRecord(call));
  if (inputPath && inputPath.includes("artifacts/visualizations/") && inputPath.endsWith(".html")) {
    add(inputPath);
  }
  return figures;
}

function execCommandOf(call: ToolCallView, preview = false): string {
  const input = inputRecord(call);
  const cmd = firstStringOf(input, ["cmd", "command", "script", "shell"]);
  if (cmd) return cmd;
  const code = firstStringOf(input, ["code"]);
  if (code) return preview ? code.split("\n", 1)[0] ?? code : code;
  return firstStringOf(input, ["description", "chars"]);
}

function exitCodeOf(call: ToolCallView): number | undefined {
  const record = resultRecord(call.result);
  if (!record) return undefined;
  return firstNumberOf(record, ["exit_code", "exitCode", "code"]);
}

function readRangeOf(call: ToolCallView): string {
  const input = inputRecord(call);
  const start = firstNumberOf(input, ["start_line", "startLine", "offset"]);
  const limit = firstNumberOf(input, ["limit"]);
  const end = firstNumberOf(input, ["end_line", "endLine"]);
  if (start === undefined && end === undefined && limit === undefined) return "";
  const from = start ?? 1;
  const to = end ?? (limit !== undefined ? from + limit - 1 : undefined);
  return to !== undefined ? `L${from}–${to}` : `L${from}+`;
}

const MAX_EXACT_DIFF_STATS_CHARS = 100_000;

function diffStatsOf(call: ToolCallView): { added: number; removed: number } | null {
  // The host counted from the whole input; this call's input may be a preview.
  if (call.diffStats) return call.diffStats;
  const diff = diffOf(call.input);
  if (diff) {
    if ("patch" in diff) {
      let added = 0;
      let removed = 0;
      const patch = diff.patch;
      let start = 0;
      while (start <= patch.length) {
        const end = patch.indexOf("\n", start);
        const stop = end === -1 ? patch.length : end;
        if (stop > start) {
          const ch = patch.charCodeAt(start);
          if (ch === 43 /* + */ && !(stop >= start + 3 && patch.startsWith("+++", start))) {
            added += 1;
          } else if (ch === 45 /* - */ && !(stop >= start + 3 && patch.startsWith("---", start))) {
            removed += 1;
          }
        }
        if (end === -1) break;
        start = end + 1;
      }
      return { added, removed };
    }
    if (diff.oldText.length + diff.newText.length > MAX_EXACT_DIFF_STATS_CHARS) {
      const oldCount = lineCountOf(diff.oldText);
      const newCount = lineCountOf(diff.newText);
      return {
        added: Math.max(0, newCount - oldCount),
        removed: Math.max(0, oldCount - newCount),
      };
    }
    const oldLines = diff.oldText ? diff.oldText.split("\n") : [];
    const newLines = diff.newText ? diff.newText.split("\n") : [];
    const oldSet = new Map<string, number>();
    for (const line of oldLines) oldSet.set(line, (oldSet.get(line) ?? 0) + 1);
    let common = 0;
    for (const line of newLines) {
      const count = oldSet.get(line) ?? 0;
      if (count > 0) {
        common += 1;
        oldSet.set(line, count - 1);
      }
    }
    return { added: newLines.length - common, removed: oldLines.length - common };
  }
  const content = writeContentOf(call);
  if (content) return { added: lineCountOf(content), removed: 0 };
  return null;
}

function writeContentOf(call: ToolCallView): string {
  return firstStringOf(inputRecord(call), ["content", "contents", "file_text", "text"]);
}

/** The one-line target beside the verb: a file, a command, a pattern, a query. */
export function toolTargetOf(call: ToolCallView, kind: ToolKind = toolKindOf(call)): string {
  const input = inputRecord(call);
  switch (kind) {
    case "exec":
      return execCommandOf(call, true) || (call.input === undefined ? call.detail : "");
    case "read":
    case "write":
    case "edit":
    case "delete": {
      const path = pathOf(input);
      return path ? basename(path) : call.detail;
    }
    case "grep":
      return firstStringOf(input, ["pattern", "query", "search_pattern", "text", "regex"]) || call.detail;
    case "glob":
      return firstStringOf(input, ["pattern", "glob_pattern", "file_pattern"]) || call.detail;
    case "ls": {
      const path = firstStringOf(input, ["path", "target_directory", "directory"]);
      return path || (call.input === undefined ? call.detail : "") || ".";
    }
    case "websearch":
      return firstStringOf(input, ["query", "search_term"]) || call.detail;
    case "webfetch":
      return firstStringOf(input, ["url"]) || call.detail;
    case "todo": {
      const todos = todosOf(call.input);
      const done = todos.filter(item => item.state === "done").length;
      return todos.length ? tr("sessions.toolChecklist", { done, total: todos.length }) : "";
    }
    case "task":
      return firstStringOf(input, ["description", "subagent_type", "subagentType", "prompt"]) || call.detail;
    case "question": {
      const questions = input.questions;
      const first = Array.isArray(questions) ? (questions[0] as Record<string, unknown> | undefined) : undefined;
      return (first && firstStringOf(first, ["question", "header"])) || call.detail;
    }
    case "review":
      return "";
    case "computer":
      return computerActionTarget(input, call.result);
    case "image": {
      const path = firstStringOf(input, ["path", "image_path", "file_path"]);
      if (path.startsWith("openbitfun://current-session/attachments/images/")) return tr("computerUse.snapshot");
      return path ? basename(path) : firstStringOf(input, ["prompt", "description"]) || call.detail;
    }
    case "skill": {
      const fromInput = firstStringOf(input, ["skill", "command", "skill_name", "skillName", "name"]);
      if (fromInput) return fromInput;
      const rec = resultRecord(call.result);
      const fromResult = rec ? firstStringOf(rec, ["skill_name", "skillName", "skill", "name"]) : "";
      return fromResult || call.detail;
    }
    default:
      return call.detail;
  }
}

/** The localized title: a verb for a known tool, `server · tool` for MCP, the name otherwise. */
export function toolTitleOf(call: ToolCallView, state: ToolRunState, kind: ToolKind = toolKindOf(call)): string {
  if (kind === "mcp") {
    const parsed = parseMcpToolName(call.name);
    return parsed ? `${parsed.server} · ${parsed.tool}` : call.name;
  }
  if (kind === "skill") return tr("nav.skills");
  if (kind === "computer") return computerActionLabel(inputRecord(call).action);
  if (kind === "generic") return call.name;
  const status = call.status?.toLowerCase();
  if (kind === "exec" && (status === "queued" || status === "waiting")) return tr("chat.tool.command");
  const keys = VERB_KEYS[kind];
  return tr(state === "running" || state === "confirmation" ? keys.running : keys.done);
}

function statusTone(state: ToolRunState): "accent" | "success" | "warning" | "muted" {
  switch (state) {
    case "running":
      return "accent";
    case "confirmation":
      return "warning";
    case "failed":
    case "cancelled":
      return "muted";
    default:
      return "success";
  }
}

/**
 * Which tool cards the user expanded, one signal per card id (the card's stable
 * key in the transcript). A toggle wakes only that card, not every card of a
 * long transcript, and a closed card never lays out its body.
 */
const expandedCardSignals = new Map<string, Signal<boolean>>();
/**
 * Bumped on `resetExpandedCards()` so reactive readers (e.g. virtualized transcript
 * block projections evaluated before a deferred session-switch fade completes) re-run
 * and subscribe to the freshly created per-card signals rather than orphaned ones.
 */
const expandedCardsEpoch = signal(0);

function expandedSignal(cardId: string): Signal<boolean> {
  let entry = expandedCardSignals.get(cardId);
  if (!entry) {
    entry = signal(false);
    expandedCardSignals.set(cardId, entry);
  }
  return entry;
}

/** Whether a card is open (reactive for that card only). */
export function isCardExpanded(cardId: string): boolean {
  expandedCardsEpoch();
  return expandedSignal(cardId)();
}

/** Forgets every card's open state; called when the transcript is disposed. */
export function resetExpandedCards(): void {
  batch(() => {
    for (const entry of expandedCardSignals.values()) {
      if (entry()) entry.set(false);
    }
    expandedCardSignals.clear();
    expandedCardsEpoch.update(epoch => epoch + 1);
  });
}

function toggleCard(cardId: string): void {
  const entry = expandedSignal(cardId);
  const open = !entry();
  entry.set(open);
  if (open) for (const listener of foldedGroupOpenListeners) listener(cardId);
}

type FoldedGroupOpenListener = (cardId: string) => void;

/**
 * Transcript panes that draw a folded group's steps as their own rows listen here: opening
 * the group inserts those rows where it sits, and a list keeps the rows under the click
 * where they were, so an expansion at the bottom edge would land below the viewport with
 * nothing to see. The pane scrolls the first step into view instead.
 */
const foldedGroupOpenListeners = new Set<FoldedGroupOpenListener>();

/** Returns the call that stops listening. */
export function addFoldedGroupOpenListener(listener: FoldedGroupOpenListener): () => void {
  foldedGroupOpenListeners.add(listener);
  return () => {
    foldedGroupOpenListeners.delete(listener);
  };
}

export function SmallCopyButton(props: { copyKey: string; text: string }) {
  const copied = signal(false);
  const label = () => copied() ? tr("common.copied") : tr("common.copy");
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });
  return (
    <IconButton
      icon={copied() ? "check" : "copy"}
      size="xs"
      boxSize={compactLayout() ? layout.touchTarget : undefined}
      iconSize={12}
      iconColor={copied() ? stateColor("done") : palette().textMuted}
      testID={`copy-${props.copyKey}`}
      accessibilityLabel={label()}
      tooltip={label()}
      onPress={() => {
        void copyTextToClipboard(props.text).then(success => {
          if (!success) return;
          copied.set(true);
          if (copyTimer) clearTimeout(copyTimer);
          copyTimer = setTimeout(() => {
            copyTimer = null;
            copied.set(false);
          }, 1500);
        });
      }}
    />
  );
}

function SectionLabel(props: { label: string; children?: JSX.Element }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
      <Text
        style={{
          color: palette().textMuted,
          fontSize: textSize(12),
          lineHeight: textLineHeight(12, 1.3),
          fontWeight: uiFontWeight("600"),
        }}
      >
        {props.label}
      </Text>
      {props.children}
    </View>
  );
}

/** A bounded monospace block with its own copy button. */
function MonoBlock(props: { copyKey: string; label: string; text: string; displayPrefix?: string; maxHeight?: number }) {
  return (
    <View style={{ gap: space.xs }}>
      <SectionLabel label={props.label}>
        <SmallCopyButton copyKey={props.copyKey} text={props.text} />
      </SectionLabel>
      <View
        style={{
          borderRadius: radii.md,
          borderCurve: "continuous",
          backgroundColor: palette().surfaceTertiary,
          overflow: "hidden",
        }}
      >
        <Scroll
          wheelLineHeight={desktopWheelLineHeight()}
          smoothWheel
          style={{ maxHeight: Math.min(props.maxHeight ?? 240, 240), minHeight: 0 }}
          scrollbar={true}
          contentStyle={{ paddingHorizontal: space.md, paddingVertical: space.sm }}
        >
          <Text
            style={{
              color: palette().textSecondary,
              fontFamily: fontMono(),
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 18 / 12),
              userSelect: "text",
            }}
          >
            {props.displayPrefix ? props.displayPrefix + props.text : props.text}
          </Text>
        </Scroll>
      </View>
    </View>
  );
}

function ResultSection(props: { call: ToolCallView; cardId: string; label?: string }) {
  const output = computed(() => {
    const result = resultTextOf(props.call);
    const detail = (props.call.error ?? "").trim();
    if (!detail) return result;
    if (!result || result === detail) return detail;
    return `${result}\n${detail}`;
  });
  return (
    <If when={output()}>
      {text => (
        <MonoBlock copyKey={`${props.cardId}-result`} label={props.label ?? tr("chat.tool.result")} text={text()} />
      )}
    </If>
  );
}

function ChecklistBody(props: { call: ToolCallView }) {
  const todos = computed(() => todosOf(props.call.input));
  const done = computed(() => todos().filter(item => item.state === "done").length);
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <View
          style={{
            flex: 1,
            height: space.xs,
            borderRadius: radii.pill,
            backgroundColor: palette().surfaceSubtle,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              height: space.xs,
              borderRadius: radii.pill,
              backgroundColor: done() === todos().length ? stateColor("done") : stateColor("working"),
              width: `${Math.round((done() / Math.max(1, todos().length)) * 100)}%`,
            }}
          />
        </View>
        <Text
          style={{
            flexShrink: 0,
            color: palette().textMuted,
            fontSize: textSize(11),
            lineHeight: textLineHeight(11, 1.25),
            fontWeight: uiFontWeight("600"),
            fontVariant: ["tabular-nums"],
          }}
        >
          {`${done()}/${todos().length}`}
        </Text>
      </View>
      <Each of={todos()} key="index">
        {item => (
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
            <View style={{ marginTop: space.chip, flexShrink: 0 }}>
              <StatusDot
                kind={item().state === "done" ? "success" : item().state === "active" ? "accent" : "muted"}
                pulse={item().state === "active"}
                size={6}
              />
            </View>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: textSize(13),
                lineHeight: textLineHeight(13, 1.45),
                color: item().state === "done" ? palette().textMuted : palette().text,
                textDecorationLine: item().state === "done" ? "line-through" : "none",
              }}
            >
              {item().text}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

/** One review note under a diff line: a field while written, then its text (spec §4.5). */
function ReviewNoteView(props: { note: ReviewNote }) {
  return (
    <View
      testID={`review-note-${props.note.id}`}
      style={{
        marginVertical: space.xs,
        marginHorizontal: space.sm,
        padding: space.sm,
        gap: space.xs,
        borderRadius: radii.md,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvas,
      }}
    >
      <If
        when={editingReviewNote() === props.note.id}
        else={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <View
              role="button"
              accessibilityLabel={`edit-review-note-${props.note.id}`}
              onPress={() => editingReviewNote.set(props.note.id)}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: compactLayout() ? layout.touchTarget : undefined,
                justifyContent: "center",
                borderRadius: radii.xs,
                cursor: "text",
              }}
              focusVisibleStyle={focusRingStyle()}
            >
              <Text style={{ color: palette().text, fontSize: textSize(13), lineHeight: textLineHeight(13, 18 / 13) }}>
                {props.note.text || tr("reviewNotes.add")}
              </Text>
            </View>
            <IconButton
              icon="close"
              size="xs"
              accessibilityLabel={`remove-review-note-${props.note.id}`}
              style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
              onPress={() => removeReviewNote(props.note.id)}
            />
          </View>
        }
      >
        <InputBox
          value={props.note.text}
          placeholder={tr("reviewNotes.add")}
          size="sm"
          autoFocus={true}
          accessibilityLabel={`review-note-input-${props.note.id}`}
          onChange={value => updateReviewNote(props.note.id, value)}
          onSubmit={() => {
            if (!props.note.text.trim()) removeReviewNote(props.note.id);
            else editingReviewNote.set(null);
          }}
        />
      </If>
    </View>
  );
}

function DiffBody(props: { call: ToolCallView; kind: ToolKind; owner?: AttachmentPreviewOwner }) {
  const maxHeight = 240;
  const lineHeight = () => textLineHeight(12, 18 / 12);
  const contentHeight = signal(maxHeight);
  const viewportHeight = () => Math.min(maxHeight, Math.max(lineHeight(), Math.ceil(contentHeight())));
  const filePath = computed(() => pathOf(props.call.input));
  const change = computed(() => {
    if (props.kind === "write") {
      const content = writeContentOf(props.call);
      return content ? { oldText: "", newText: content } : null;
    }
    return diffOf(props.call.input);
  });
  const ownerKey = () =>
    props.owner?.sessionId
      ? sessionKey(props.owner.sessionId, props.owner.deviceId ?? undefined)
      : activeSessionKey();
  const notes = computed(() =>
    reviewNotesFor(ownerKey()).filter(note => note.path === (filePath() ?? "")),
  );
  return (
    <If when={change()}>
      {value => (
        <View
          style={{
            borderRadius: radii.md,
            borderCurve: "continuous",
            overflow: "hidden",
            backgroundColor: palette().surfaceTertiary,
          }}
        >
          <View testID="tool-diff-preview" style={{ height: viewportHeight() }}>
            <DiffView
              oldValue={"oldText" in value() ? (value() as { oldText: string }).oldText : null}
              newValue={"newText" in value() ? (value() as { newText: string }).newText : null}
              patch={"patch" in value() ? (value() as { patch: string }).patch : null}
              language={inferCodeLanguage(filePath() ?? undefined)}
              layout="unified"
              indicators="bars"
              inline="wordAlt"
              lineNumbers={true}
              selectLineOnPress={true}
              fontFamily={fontMono()}
              fontSize={textSize(12)}
              lineHeight={lineHeight()}
              onScroll={({ contentSize }) => {
                if (contentSize.height > 0 && contentSize.height !== untracked(contentHeight)) {
                  contentHeight.set(contentSize.height);
                }
              }}
              styles={createDiffViewStyles()}
              annotations={notes().map(note => ({ id: note.id, side: note.side, line: note.end }))}
              renderAnnotation={annotation => {
                const note = notes().find(item => item.id === annotation.id);
                return note ? <ReviewNoteView note={note} /> : <View />;
              }}
              renderAddAnnotation={range => (
                <View
                  role="button"
                  accessibilityLabel={tr("reviewNotes.add")}
                  tooltip={resolveTooltip(tr("reviewNotes.add"))}
                  onPress={() => {
                    const key = ownerKey();
                    if (!key) return;
                    const side: "old" | "new" = range.side === "old" ? "old" : "new";
                    const patch = "patch" in value() ? (value() as { patch: string }).patch : undefined;
                    addReviewNote({
                      sessionKey: key,
                      path: filePath() ?? "",
                      side,
                      start: range.start,
                      end: range.end,
                      ...(patch
                        ? {
                            startNumber: patchLineNumber(patch, side, range.start),
                            endNumber: patchLineNumber(patch, side, range.end),
                          }
                        : {}),
                    });
                  }}
                  style={{
                    width: space.lg,
                    height: space.lg,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: radii.xs,
                    backgroundColor: palette().accentSoft,
                    cursor: "pointer",
                    userSelect: "none",
                    ...pressTransition(MOTION_DURATION.fast),
                  }}
                  activeStyle={tactileActiveStyle(0.97)}
                  focusVisibleStyle={focusRingStyle()}
                >
                  <Icon name="message-circle" size={12} color={palette().accent} />
                </View>
              )}
              style={{ flex: 1 }}
            />
          </View>
        </View>
      )}
    </If>
  );
}

/** Rows a search or a listing returned, as the host sent them. */
function listRowsOf(call: ToolCallView): string[] {
  const result = call.result;
  const fromArray = (list: unknown[]): string[] =>
    list
      .map(entry => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object") {
          const record = entry as Record<string, unknown>;
          const path = firstStringOf(record, ["path", "file", "file_path", "name"]);
          const line = firstNumberOf(record, ["line", "line_number", "lineNumber"]);
          const preview = firstStringOf(record, ["preview", "content", "text", "match"]);
          return [path, line !== undefined ? String(line) : "", preview].filter(Boolean).join(":");
        }
        return "";
      })
      .filter(Boolean);
  if (Array.isArray(result)) return fromArray(result);
  const record = resultRecord(result);
  if (record) {
    for (const key of ["files", "matches", "entries", "results", "items"]) {
      const list = record[key];
      if (Array.isArray(list)) return fromArray(list);
    }
  }
  const text = resultTextOf(call);
  return text ? text.split("\n").filter(line => line.trim()) : [];
}

function pathOfListRow(row: string): string {
  const trimmed = row.trim().replace(/^[-*]\s+/, "");
  const colon = trimmed.search(/:\d+/);
  return colon > 0 ? trimmed.slice(0, colon) : trimmed;
}

type OpenToolFile = (path: string, base?: string, menu?: ContextMenuEvent) => void;

function ListBody(props: { call: ToolCallView; cardId: string; openFile?: OpenToolFile }) {
  const rows = computed(() => listRowsOf(props.call));
  const visible = computed(() => rows().slice(0, 60));
  function selectRow(row: string, menu?: ContextMenuEvent) {
    // Glob returns names relative to its search directory. Grep displays workspace-relative names.
    if (toolKindOf(props.call) === "glob") {
      const result = resultRecord(props.call.result);
      const path = Array.isArray(result?.matches) ? row : pathOfListRow(row);
      const base = result && firstStringOf(result, ["matches_relative_to"]);
      props.openFile?.(path, base || toolFilePath(props.call) || undefined, menu);
    } else {
      props.openFile?.(pathOfListRow(row), undefined, menu);
    }
  }
  return (
    <View style={{ gap: space.xs }}>
      <SectionLabel label={tr("chat.tool.matches", { count: rows().length })}>
        <SmallCopyButton copyKey={`${props.cardId}-list`} text={rows().join("\n")} />
      </SectionLabel>
      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: 240, minHeight: 0 }} scrollbar={true}>
        <List<string> viewport="parent" each={visible()} keyExtractor={(_, index) => String(index)}
          estimatedItemSize={props.openFile && compactLayout() ? layout.touchTarget : textLineHeight(12, 1.5) + 2 * space.hair}
          contentStyle={{ gap: space.hair }}>
          {row => (
            <View
              role={props.openFile ? "button" : undefined}
              onPress={() => selectRow(row())}
              onContextMenu={props.openFile ? event => selectRow(row(), event) : undefined}
              style={{
                minHeight: props.openFile && compactLayout() ? layout.touchTarget : undefined,
                justifyContent: "center",
                paddingHorizontal: space.chip,
                paddingVertical: space.hair,
                borderRadius: radii.xs,
                cursor: props.openFile ? "pointer" : "default",
                userSelect: props.openFile ? "none" : undefined,
                ...pressTransition(MOTION_DURATION.fast),
              }}
              hoverStyle={props.openFile ? { backgroundColor: palette().surfaceSubtle } : undefined}
              activeStyle={props.openFile ? tactileActiveStyle(0.985) : undefined}
              focusVisibleStyle={props.openFile ? focusRingStyle() : undefined}
            >
              <Text
                style={{
                  color: palette().textSecondary,
                  fontFamily: fontMono(),
                  fontSize: textSize(12),
                  lineHeight: textLineHeight(12, 1.5),
                  numberOfLines: 1,
                  textOverflow: "ellipsis-middle",
                }}
              >
                {row()}
              </Text>
            </View>
          )}
        </List>
      </Scroll>
      <If when={rows().length > visible().length}>
        <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3) }}>
          {tr("chat.tool.moreRows", { count: rows().length - visible().length })}
        </Text>
      </If>
    </View>
  );
}

interface WebResultRow {
  title: string;
  url: string;
  snippet: string;
}

function webResultsOf(call: ToolCallView): WebResultRow[] {
  const record = resultRecord(call.result);
  const list = Array.isArray(call.result) ? call.result : Array.isArray(record?.results) ? (record?.results as unknown[]) : [];
  const rows: WebResultRow[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const url = firstStringOf(row, ["url", "link", "href"]);
    if (!url) continue;
    rows.push({
      url,
      title: firstStringOf(row, ["title", "name"]) || url,
      snippet: firstStringOf(row, ["snippet", "summary", "content", "description"]),
    });
    if (rows.length === 12) break;
  }
  return rows;
}

function WebLinkRow(props: { row: WebResultRow }) {
  const hasTitle = () => Boolean(props.row.title && props.row.title !== props.row.url);
  return (
    <View
      role="button"
      accessibilityLabel={`web-result-${props.row.url}`}
      onPress={() => void openUrl(props.row.url).catch(() => undefined)}
      style={{
        gap: space.hair,
        minHeight: compactLayout() ? layout.touchTarget : undefined,
        justifyContent: "center",
        paddingHorizontal: space.chip,
        paddingVertical: space.xs,
        borderRadius: radii.xs,
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
      activeStyle={tactileActiveStyle(0.985)}
      focusVisibleStyle={focusRingStyle()}
    >
      <Text
        style={{
          color: palette().accent,
          fontSize: textSize(13),
          lineHeight: textLineHeight(13, 1.35),
          fontWeight: uiFontWeight("500"),
          numberOfLines: 1,
          textOverflow: hasTitle() ? "ellipsis" : "ellipsis-middle",
        }}
      >
        {hasTitle() ? props.row.title : props.row.url}
      </Text>
      <If when={hasTitle()}>
        <Text
          style={{
            color: palette().textMuted,
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.3),
            numberOfLines: 1,
            textOverflow: "ellipsis-middle",
          }}
        >
          {props.row.url}
        </Text>
      </If>
      <If when={props.row.snippet}>
        <Text
          style={{
            color: palette().textSecondary,
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.45),
            numberOfLines: 2,
            textOverflow: "ellipsis",
          }}
        >
          {props.row.snippet}
        </Text>
      </If>
    </View>
  );
}

const agentSessionTools = new Set(["agentspawn", "agentfork", "agentsendinput"]);

function subagentSessionOf(call: ToolCallView): string {
  if (call.subagentSessionId) return call.subagentSessionId;
  const fromInput = firstStringOf(inputRecord(call), ["session_id", "sessionId"]);
  if (fromInput) return fromInput;
  const record = resultRecord(call.result);
  return record ? firstStringOf(record, ["session_id", "sessionId", "subagent_session_id", "subagentSessionId"]) : "";
}

/** How many subagent steps a Task card lists before "Show all". */
const SUBAGENT_STEP_PREVIEW = 8;
const subagentStepsOpen = signal<Record<string, boolean>>({});

/** One row per thing the subagent did, in the host's order: its tool calls and its answer text. */
interface SubagentStepRow {
  key: string;
  icon: IconName;
  title: string;
  target: string;
  state: ToolRunState;
}

function subagentStepRows(call: ToolCallView, showAll: boolean) {
  const items = call.subagentItems ?? [];
  const rows: SubagentStepRow[] = [];
  // Count earlier steps without decoding their tool inputs or flattening long replies.
  let total = 0;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind !== "tool" && !(item.kind === "text" && /\S/.test(item.text))) continue;
    total++;
    if (!showAll && rows.length >= SUBAGENT_STEP_PREVIEW) continue;
    if (item.kind === "tool") {
      const step = toolCallOf(item.tool);
      const kind = toolKindOf(step);
      const state = persistedToolState(step);
      rows.push({
        key: `tool:${item.tool.id || index}`,
        icon: ICON_BY_KIND[kind],
        title: toolTitleOf(step, state, kind),
        target: toolTargetOf(step, kind),
        state,
      });
    } else {
      rows.push({
        key: `text:${item.id || index}`,
        icon: "chat",
        title: tr("chat.tool.task.stepReply"),
        target: item.text.replace(/\s+/g, " ").trim(),
        state: "completed",
      });
    }
  }
  return { total, rows: rows.reverse() };
}

/** The subagent's steps under a Task card, read from the transcript view's nested items. */
export function SubagentSteps(props: { call: ToolCallView; cardId: string }) {
  const showAll = computed(() => subagentStepsOpen()[props.cardId] === true);
  const steps = computed(() => subagentStepRows(props.call, showAll()));
  const hidden = () => steps().total - steps().rows.length;
  return (
    <View style={{ gap: space.hair }} accessibilityLabel={`subagent-steps-${props.cardId}`}>
      <SectionLabel label={formatPlural(steps().total, "chat.tool.task.stepsOne", "chat.tool.task.stepsOther")} />
      <If when={hidden() > 0}>
        <View
          role="button"
          accessibilityLabel={`subagent-steps-all-${props.cardId}`}
          onPress={() => {
            subagentStepsOpen.update(current => ({ ...current, [props.cardId]: true }));
          }}
          style={{
            minHeight: compactLayout() ? layout.touchTarget : undefined,
            justifyContent: "center",
            paddingVertical: space.xs,
            paddingHorizontal: space.chip,
            borderRadius: radii.xs,
            cursor: "pointer",
            alignSelf: "flex-start",
            userSelect: "none",
            ...pressTransition(MOTION_DURATION.fast),
          }}
          hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
          activeStyle={tactileActiveStyle(0.98)}
          focusVisibleStyle={focusRingStyle()}
        >
          <Text style={{ color: palette().accent, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3), fontWeight: uiFontWeight("500") }}>
            {tr("chat.tool.task.showEarlier", { count: hidden() })}
          </Text>
        </View>
      </If>
      <Each of={steps().rows} key={row => row.key}>
        {row => (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              minHeight: space.xxl,
              paddingHorizontal: space.chip,
              marginLeft: -space.chip,
            }}
          >
            <TranscriptRowIconSlot>
              <Icon
                name={row().icon}
                size={14}
                color={row().state === "running" ? stateColor("working") : stateColor("idle")}
              />
            </TranscriptRowIconSlot>
            <Text
              style={{
                flexShrink: 0,
                maxWidth: "45%",
                color: palette().textSecondary,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.35),
                fontWeight: uiFontWeight("500"),
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {row().title}
            </Text>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                color: palette().textMuted,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.35),
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {row().target}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

function imageSourceOf(call: ToolCallView): string {
  const scan = (value: unknown, depth: number): string => {
    if (depth > 3) return "";
    if (typeof value === "string") {
      return value.startsWith("data:image/") || /^https?:\/\//.test(value) ? value : "";
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = scan(entry, depth + 1);
        if (found) return found;
      }
      return "";
    }
    if (value && typeof value === "object") {
      for (const key of ["data_url", "dataUrl", "url", "image_url", "imageUrl", "images", "image"]) {
        const found = scan((value as Record<string, unknown>)[key], depth + 1);
        if (found) return found;
      }
    }
    return "";
  };
  return scan(call.result, 0);
}

function argumentsTextOf(call: ToolCallView): string {
  if (call.input === undefined || call.input === null) return call.detail;
  if (typeof call.input === "string") return call.input;
  try {
    return JSON.stringify(call.input, null, 2) ?? "";
  } catch {
    return call.detail;
  }
}

function SmallButton(props: { label: string; icon: IconName; accessibilityLabel: string; onPress: () => void }) {
  return (
    <Button
      label={props.label}
      variant="secondary"
      size="sm"
      leadingIcon={props.icon}
      accessibilityLabel={props.accessibilityLabel}
      style={{
        alignSelf: "flex-start",
        minHeight: compactLayout() ? layout.touchTarget : undefined,
      }}
      onPress={props.onPress}
    />
  );
}

function ToolImagePreview(props: { src: string }) {
  const failed = signal(false);
  return (
    <If
      when={!failed()}
      else={
        <Text
          style={{
            color: palette().textMuted,
            fontFamily: fontMono(),
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.45),
            numberOfLines: 2,
            textOverflow: "ellipsis-middle",
          }}
        >
          {tr("computerUse.frameError")}
        </Text>
      }
    >
      {(() => {
        let thumbRef: ViewRef | null = null;
        return (
      <View
        ref={el => { thumbRef = el; }}
        role="button"
        accessibilityLabel="tool-image-preview"
        onPress={() => void openImageLightboxFromRef({ src: props.src }, thumbRef)}
        style={{
          alignSelf: "flex-start",
          borderRadius: radii.sm,
          overflow: "hidden",
          cursor: "pointer",
        }}
        hoverStyle={{ opacity: 0.92 }}
        activeStyle={tactileActiveStyle(0.985)}
        focusVisibleStyle={focusRingStyle()}
      >
        <Image
          src={props.src}
          onError={() => failed.set(true)}
          style={{ width: 360, height: 204, maxWidth: "100%", borderRadius: radii.sm, objectFit: "contain" }}
        />
      </View>
        );
      })()}
    </If>
  );
}

function computerStopped(call: ToolCallView): boolean {
  const error = call.error ?? resultRecord(call.result)?.error;
  return typeof error === "string" && error.includes("[CONTROL_STOPPED]");
}

function ToolObservation(props: { call: ToolCallView; kind: ToolKind; owner: AttachmentPreviewOwner }) {
  const result = computed(() => resultRecord(props.call.result) ?? {});
  const preview = computed(() => {
    const reference = firstStringOf(result(), ["source_image_reference", "path"]);
    const path = reference || (props.kind === "image" ? firstStringOf(inputRecord(props.call), ["path", "image_path", "file_path"]) : "");
    if (path?.startsWith("openbitfun://current-session/attachments/images/") && !shortenedFilePath(path)) {
      return sessionToolImagePreview(path, props.owner) ?? { status: "loading" as const };
    }
    const inline = props.kind === "image" ? imageSourceOf(props.call) : "";
    return inline ? { status: "ready" as const, dataUrl: inline } : null;
  });
  const source = computed(() => {
    const entry = preview();
    return entry?.status === "ready" ? entry.dataUrl : "";
  });
  const retry = computed(() => {
    const entry = preview();
    return entry?.status === "error" ? entry.retry : undefined;
  });
  const hint = computed(() => {
    const receipt = result();
    if (props.kind === "computer") {
      if (receipt.input_may_have_been_submitted || receipt.status === "partial") return tr("computerUse.partial");
      if (receipt.observation_error) return tr("computerUse.verify");
    }
    const error = props.call.error || receipt.error;
    if (typeof error !== "string") return "";
    if (error.includes("[STALE_CAPTURE]")) return tr("computerUse.expired");
    if (error.includes("Image understanding model is not configured")) return tr("computerUse.noVision");
    return "";
  });
  const steps = computed(() => {
    const receipt = result();
    return props.kind === "computer" && receipt.action === "app_batch" && Array.isArray(receipt.steps)
      ? receipt.steps as { index?: number; action?: string; status?: string }[] : [];
  });
  const stepLabel = (step: ReturnType<typeof steps>[number]) => {
    const label = computerActionLabel(step?.action);
    if (step?.action !== "app_key_chord" || step.index === undefined) return label;
    const inputs = inputRecord(props.call).steps;
    const keys = Array.isArray(inputs) && toolInputRecord(inputs[step.index]).keys;
    return Array.isArray(keys) ? [label, computerActionTarget({ keys })].join(" · ") : label;
  };
  return <>
    <If when={steps().length > 0}>
      <View style={{ gap: space.xs }}>
        <Each of={steps()} key="index">{step =>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ flex: 1, minWidth: 0, color: palette().textSecondary, fontSize: textSize(13) }}>
              {stepLabel(step())}
            </Text>
            <Text style={{ color: step()?.status === "failed" ? stateColor("needs_you") : palette().textMuted, fontSize: textSize(12) }}>
              {step()?.status === "failed" ? tr("state.failed") : computerReceiptLabel({ status: step()?.status })}
            </Text>
          </View>
        }</Each>
      </View>
    </If>
    <If when={preview()}>{entry =>
      <If when={entry().status === "ready"} else={<>
        <Text style={{ color: palette().textMuted, fontSize: textSize(12) }}>
          {tr(entry().status === "loading" ? "common.loading" : "computerUse.frameError")}
        </Text>
        <If when={retry()}>
          <SmallButton icon="refresh" accessibilityLabel="tool-preview-retry" label={tr("common.retry")} onPress={() => retry()?.()} />
        </If>
      </>}>
        <ToolImagePreview src={source()} />
      </If>
    }</If>
    <If when={hint()}>{message => <InlineBanner tone="warning" message={message()} />}</If>
  </>;
}

function ToolBody(props: { subagentHeaderAction?: boolean; call: ToolCallView; cardId: string; kind: ToolKind; reviewTarget?: ReviewTarget | null; openFile: OpenToolFile; owner: AttachmentPreviewOwner }) {
  const kind = () => props.kind;
  const details = signal(false);
  const isRunCode = () => normalizeToolName(props.call.name) === "runcode";
  const webResults = computed(() => kind() === "websearch" ? webResultsOf(props.call) : []);
  const figures = computed(() => visualizationFiguresOf(props.call));
  const fetchedPage = computed(() => {
    if (kind() !== "webfetch") return null;
    const url = firstStringOf(inputRecord(props.call), ["url"]);
    if (!url) return null;
    const result = resultRecord(props.call.result);
    const title = result ? firstStringOf(result, ["title"]).trim() : "";
    return { url, title, snippet: "" };
  });
  const report = computed(() => kind() === "review" && !props.call.detailOmitted && !props.call.error && props.call.success !== false
    ? codeReviewReport(props.call.result) : null);
  const loadingReport = () => kind() === "review" && toolDetailState(props.call) === "loading";
  return (
    <View style={{ gap: space.sm }}>
      <If when={kind() === "todo"}>
        <ChecklistBody call={props.call} />
      </If>
      <If when={kind() === "edit" || kind() === "write"}>
        <DiffBody call={props.call} kind={kind()} owner={props.owner} />
      </If>
      <If when={kind() === "exec" ? execCommandOf(props.call) : ""}>
        {command => (
          <MonoBlock
            copyKey={`${props.cardId}-command`}
            label={tr(isRunCode() ? "chat.tool.code" : "chat.tool.command")}
            text={command()}
            displayPrefix={isRunCode() ? undefined : "$ "}
            maxHeight={140}
          />
        )}
      </If>
      <If when={kind() === "grep" || kind() === "glob" || kind() === "ls"}>
        <ListBody call={props.call} cardId={props.cardId} openFile={kind() !== "ls" ? props.openFile : undefined} />
      </If>
      <If when={webResults().length > 0}>
        <View style={{ gap: space.hair }}>
          <Each of={webResults()} key={row => row.url}>
            {row => <WebLinkRow row={row()} />}
          </Each>
        </View>
      </If>
      <If when={fetchedPage()}>
        {page => <WebLinkRow row={page()} />}
      </If>
      <If when={kind() === "task" ? firstStringOf(inputRecord(props.call), ["prompt"]) : ""}>
        {prompt => (
          <Text
            style={{
              color: palette().textSecondary,
              fontSize: textSize(13),
              lineHeight: textLineHeight(13, 1.5),
              numberOfLines: 6,
              textOverflow: "ellipsis",
              userSelect: "text",
            }}
          >
            {prompt()}
          </Text>
        )}
      </If>
      <If when={kind() === "task" && (props.call.subagentItems?.length ?? 0) > 0}>
        <SubagentSteps call={props.call} cardId={props.cardId} />
      </If>
      <If when={kind() === "task" && !props.subagentHeaderAction ? subagentSessionOf(props.call) : ""}>
        {sessionId => (
          <SmallButton
            label={tr("chat.tool.openSession")}
            icon="external-link"
            accessibilityLabel={`open-subagent-${sessionId()}`}
            onPress={() => selectSession(sessionId())}
          />
        )}
      </If>
      <If when={kind() === "image" || kind() === "computer"}>
        <ToolObservation call={props.call} kind={kind()} owner={props.owner} />
      </If>
      <If when={kind() === "computer"}>
        <If when={props.call.error && !computerStopped(props.call) && !props.call.error.includes("[STALE_CAPTURE]") && !details()}>
          <Text style={{ color: palette().textSecondary, fontSize: textSize(13), numberOfLines: 4, userSelect: "text" }}>
            {props.call.error}
          </Text>
        </If>
        <SmallButton label={tr(details() ? "common.showLess" : "common.details")}
          accessibilityLabel="computer-use-details" icon={details() ? "chevron-up" : "chevron-down"}
          onPress={() => details.set(!details())} />
        <If when={details()}>
          <MonoBlock copyKey={`${props.cardId}-args`} label={tr("chat.tool.arguments")} text={argumentsTextOf(props.call)} maxHeight={160} />
          <ResultSection call={props.call} cardId={props.cardId} />
        </If>
      </If>
      <If when={figures().length > 0}>
        <View style={{ gap: space.xs }}>
          <Each of={figures()} key={fig => fig.path}>
            {fig => (
              <View
                testID={`tool-figure-${fig().slug}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.md,
                  paddingVertical: space.sm,
                  borderRadius: radii.md,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().surfaceTertiary,
                }}
              >
                <Icon name="sparkles" size={14} color={palette().accent} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={{ color: palette().text, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.35), fontWeight: uiFontWeight("500") }}>
                    {fig().title || fig().slug}
                  </Text>
                  <Text
                    style={{
                      color: palette().textMuted,
                      fontFamily: fontMono(),
                      fontSize: textSize(11),
                      lineHeight: textLineHeight(11, 1.3),
                      numberOfLines: 1,
                      textOverflow: "ellipsis-middle",
                    }}
                  >
                    {fig().path}
                  </Text>
                </View>
                <SmallCopyButton copyKey={`${props.cardId}-fig-${fig().slug}`} text={fig().path} />
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={kind() === "mcp" || kind() === "generic" || kind() === "question" || kind() === "skill" ? argumentsTextOf(props.call) : ""}>
        {args => (
          <MonoBlock copyKey={`${props.cardId}-args`} label={tr("chat.tool.arguments")} text={args()} maxHeight={160} />
        )}
      </If>
      {/* wave22-p5: an MCP tool with an interactive UI opens it in a panel. */}
      <If when={kind() === "mcp"}>
        <McpAppLauncher call={props.call} cardId={props.cardId} deviceId={() => props.owner.deviceId ?? activeSessionDevice()} />
      </If>
      <If when={report()}>
        {value => <CodeReviewReport report={value()} actions={
          <If when={props.reviewTarget && props.call.id ? { target: props.reviewTarget, reportId: props.call.id } : null}>
            {source => {
              const supports = (capability: string) => !fleetActive() ||
                Boolean(fleetDeviceById(source().target.deviceId)?.hostCapabilities?.includes(capability));
              const canFix = () => supports("review_remediation_v1");
              const canRetry = () => value().hasIncompleteChecks && supports("review_coverage_retry_v1");
              return <If when={canFix() || canRetry()}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                  <If when={canFix()}><ReviewRemediation target={source().target} reportId={source().reportId} /></If>
                  <If when={canRetry()}><ReviewCoverageRetry target={source().target} reportId={source().reportId} /></If>
                </View>
              </If>;
            }}
          </If>
        } />}
      </If>
      <If when={loadingReport()}>
        <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.5) }}>
          {tr("chat.review.loading")}
        </Text>
      </If>
      <If when={kind() === "review" && !report() && !props.call.detailOmitted && props.call.success === true && !props.call.error}>
        <InlineBanner tone="warning" message={tr("chat.review.unavailable")} />
      </If>
      <If when={!report() && !loadingReport() && kind() !== "computer" && kind() !== "grep" && kind() !== "glob" && kind() !== "ls" && webResults().length === 0}>
        <ResultSection
          call={props.call}
          cardId={props.cardId}
          label={kind() === "exec" && !isRunCode() ? tr("chat.tool.output") : undefined}
        />
      </If>
      <If when={(kind() === "grep" || kind() === "glob" || kind() === "ls") && Boolean(props.call.error)}>
        <MonoBlock copyKey={`${props.cardId}-result`} label={tr("chat.tool.result")} text={props.call.error ?? ""} />
      </If>
    </View>
  );
}

/** O(1) zero-serialization check for whether a collapsed tool call has a result payload. */
function hasRawResult(call: ToolCallView): boolean {
  const result = call.result;
  if (typeof result === "string") return result.trim().length > 0;
  if (result !== undefined && result !== null) {
    if (Array.isArray(result)) return result.length > 0;
    if (typeof result === "object") {
      for (const _ in result as Record<string, unknown>) return true;
      return false;
    }
    return true;
  }
  return Boolean(call.resultForAssistant && call.resultForAssistant.trim());
}

/** O(1) zero-serialization check for whether a collapsed tool call has arguments to inspect. */
function hasRawArguments(call: ToolCallView): boolean {
  const input = call.input;
  if (typeof input === "string") return input.trim().length > 0;
  if (input !== undefined && input !== null) {
    if (Array.isArray(input)) return input.length > 0;
    if (typeof input === "object") {
      for (const _ in input as Record<string, unknown>) return true;
      return Boolean(call.detail);
    }
    return true;
  }
  return Boolean(call.detail);
}

function hasBody(call: ToolCallView, kind: ToolKind): boolean {
  if (call.detailOmitted || call.error || hasRawResult(call)) return true;
  if (kind === "review") return call.success === true;
  if (kind === "todo") return todosOf(call.input).length > 0;
  if (kind === "edit") return diffOf(call.input) !== null;
  if (kind === "write") return Boolean(writeContentOf(call));
  if (kind === "exec") return Boolean(execCommandOf(call));
  if (kind === "task") {
    return Boolean(firstStringOf(inputRecord(call), ["prompt"]) || subagentSessionOf(call) || call.subagentItems?.length);
  }
  if (kind === "mcp" || kind === "generic" || kind === "question" || kind === "skill" || kind === "computer") return hasRawArguments(call);
  return false;
}

function stateLabel(state: ToolRunState, call: ToolCallView): string {
  switch (state) {
    case "cancelled":
      return call.status?.toLowerCase() === "rejected" ? tr("chat.tool.rejected") : tr("chat.tool.cancelled");
    case "confirmation":
      return tr("chat.tool.awaitingApproval");
    case "running": {
      const status = call.status?.toLowerCase();
      if (status === "queued") return tr("state.queued");
      if (status === "waiting") return tr("state.waiting");
      return "";
    }
    default:
      return "";
  }
}

/**
 * Shared geometry for every quiet transcript row (`ThinkingBlock`, `ToolCard`,
 * `ExploreGroupCard`, `SubagentSteps`, and inline status lines):
 * - Hover hit-pill bleeds `-space.chip` (-6px) so the 16×16 leading icon slot
 *   starts flush at `x = 0` with Markdown prose (icon center `x = 8px`).
 * - Fixed `space.sm` (8px) gap places every label at `x = 24px`.
 * - Expanded guide rails sit at `marginLeft: 7` (centered beneath `x = 8px`)
 *   with child content starting at `x = 24px` directly under the row's label.
 */
export const TRANSCRIPT_ROW_ICON_SLOT = 16;
export const TRANSCRIPT_ROW_RAIL_OFFSET = 7;

export function transcriptRowMinHeight(): number {
  return compactLayout() ? layout.touchTarget : controlHeight.sm;
}

export function transcriptRowStyle(interactive: boolean): ViewStyle {
  return { ...flowTranscriptRowStyle(transcriptRowMinHeight(), interactive), ...pressTransition(MOTION_DURATION.fast) };
}

/** Fixed 16×16 centered leading icon/spinner slot so SVGs and matrix spinners never drift. */
export function TranscriptRowIconSlot(props: { children?: JSX.Element; style?: ViewStyle }) {
  return <FlowRowIconSlot size={TRANSCRIPT_ROW_ICON_SLOT} style={props.style}>{props.children}</FlowRowIconSlot>;
}

/** Fixed 14×14 centered rotating chevron shared by every collapsible transcript row. */
export function TranscriptRowChevron(props: { expanded: () => boolean }) {
  return (
    <View
      style={{
        width: 14,
        height: 14,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        ...rotatingChevronStyle(props.expanded()),
      }}
    >
      <Icon name="chevron-right" size={12} color={palette().textMuted} />
    </View>
  );
}

/**
 * Mounted with an opened card's body: a result the host shortened is read whole
 * (its preview stays in place meanwhile, so the body never opens empty), and a
 * read that fails says so and offers another try.
 */
function ToolDetailNotice(props: { call: ToolCallView; cardId: string }) {
  effect(() => {
    const call = props.call;
    if (call.detailOmitted) untracked(() => void loadToolDetail(call));
  });
  return (
    <If when={toolDetailState(props.call) === "failed"}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingTop: space.xs }}>
        <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.45) }}>
          {tr("chat.tool.detailFailed")}
        </Text>
        <SmallButton
          label={tr("common.retry")}
          icon="refresh"
          accessibilityLabel={`tool-detail-retry-${props.cardId}`}
          onPress={() => void loadToolDetail(props.call)}
        />
      </View>
    </If>
  );
}

function shortenedFilePath(path: string): boolean {
  return path === "…" || path.endsWith("\n…");
}

function toolFilePath(call: ToolCallView): string | null {
  // Structured results name the actual operand, which may be in a session worktree.
  // Even a full turn can have a bounded result. Its original input is still available.
  const resolved = pathOf(call.result);
  if (resolved && (call.detailOmitted || !shortenedFilePath(resolved))) return resolved;
  return pathOf(inputRecord(call));
}

/**
 * One tool call. The summary row is always drawn; the body only once opened, so
 * a long transcript does not build hundreds of diff views it never shows.
 */
export function ToolCard(props: {
  call: ToolCallView; cardId: string; status?: ToolRunState; reviewTarget?: ReviewTarget | null; live?: boolean;
  onOpenSubagent?: () => void;
  fileContext?: () => SessionLinkContext | null;
  sessionId?: string | null;
  workspaceId?: string | null;
  deviceId?: string | null;
}) {
  const kind = computed(() => toolKindOf(props.call));
  const state = computed<ToolRunState>(() => props.status ?? persistedToolState(props.call));
  const expandable = computed(() => hasBody(props.call, kind()));
  const expanded = computed(() => isCardExpanded(props.cardId));
  const filePath = computed(() => {
    if (!["read", "write", "edit", "delete", "image"].includes(kind())) return null;
    return toolFilePath(detailedToolCall(props.call));
  });
  const openFile: OpenToolFile = (path, base, menu) => {
    const workspace = activeWorkspace();
    const context = props.fileContext ? props.fileContext() : workspace && {
      root: workspace.rootPath, workspaceId: workspace.id, isRemoteWorkspace: isRemoteWorkspace(workspace),
      sessionId: activeSessionId(), deviceId: deviceContext(), pane: 0 as const,
    };
    const target = sessionFileTarget(context, path, base);
    if (!target) {
      pushToast(tr("chat.historyActionNotReady"), "warning");
      return;
    }
    if (menu) showSessionFileMenu(menu, target);
    else void openSessionFileLink(target);
  };
  let disposed = false;
  cleanup(() => { disposed = true; });
  const openHeaderFile = async (menu?: ContextMenuEvent) => {
    let path = filePath();
    if (!path) return;
    const call = props.call;
    // The host marks truncated strings in a transcript summary. Read this turn on demand
    // before using a shortened operand for I/O.
    if (call.detailOmitted && shortenedFilePath(path)) {
      await loadToolDetail(call);
      if (disposed || props.call !== call) return;
      const whole = detailedToolCall(call);
      if (whole === call) {
        pushToast(tr("chat.tool.detailFailed"), "warning");
        return;
      }
      path = toolFilePath(whole);
    }
    if (path) openFile(path, undefined, menu);
  };
  const stats = computed(() => (kind() === "edit" || kind() === "write" ? diffStatsOf(props.call) : null));
  const exitCode = computed(() => (kind() === "exec" ? exitCodeOf(props.call) : undefined));
  const rejected = computed(() => state() === "cancelled" && props.call.status?.toLowerCase() === "rejected");
  const muted = computed(() => state() === "cancelled" && !rejected());
  const waiting = computed(() => ["queued", "waiting"].includes(props.call.status?.toLowerCase() ?? ""));
  const statusText = computed(() => {
    if (kind() === "computer" || kind() === "image") {
      if (kind() === "computer" && computerStopped(props.call)) return tr("state.stopped");
      if (state() === "failed") return tr("state.failed");
      if (kind() === "computer" && state() === "completed") return computerReceiptLabel(resultRecord(props.call.result) ?? {});
    }
    return stateLabel(state(), props.call);
  });
  const statusColor = computed(() =>
    state() === "confirmation" || rejected() ? stateColor("needs_you") : palette().textMuted,
  );
  const hoverHint = computed(() => {
    const duration = state() === "completed" || state() === "failed" ? formatDuration(props.call.durationMs) : "";
    const code = exitCode();
    return [filePath(), duration, code !== undefined && state() !== "running" ? tr("chat.tool.exitCode", { code }) : ""].filter(Boolean).join(" · ");
  });
  const textStyle = () => ({
    fontSize: textSize(toolCardMetrics.fontSize),
    lineHeight: textLineHeight(toolCardMetrics.fontSize, toolCardMetrics.lineHeight),
    numberOfLines: 1, textOverflow: "ellipsis" as const,
  });

  const activelyRunning = computed(() => state() === "running" && !waiting());
  const subagentHeaderAction = () => Boolean(props.onOpenSubagent) && agentSessionTools.has(normalizeToolName(props.call.name));
  const titleLabel = computed(() => toolTitleOf(props.call, state(), kind()));
  const targetLabel = computed(() => {
    if (kind() === "webfetch" && expanded() && expandable() && firstStringOf(inputRecord(props.call), ["url"])) return "";
    return toolTargetOf(props.call, kind());
  });

  return <ToolCardFrame
    name={props.call.name} expanded={expanded()} canExpand={expandable()}
    leadingKey={activelyRunning() ? "running" : waiting() ? "waiting" : rejected() ? "rejected" : `settled:${kind()}`}
    live={props.live}
    muted={muted()} confirmation={state() === "confirmation"} hint={hoverHint() || undefined}
    onToggle={() => toggleCard(props.cardId)}
    onHeaderContextMenu={filePath() ? event => void openHeaderFile(event) : undefined}
    actions={<>
      <If when={subagentHeaderAction()}>
        <IconButton icon="panel-right" size="xs" iconSize={toolCardMetrics.iconSize}
          boxSize={toolCardHeaderHeight()}
          accessibilityLabel={tr("chat.tool.openSubagent")} tooltip={tr("chat.tool.openSubagent")}
          testID={`open-subagent-${props.cardId}`}
          onPress={() => props.onOpenSubagent?.()} />
      </If>
      <If when={filePath() ?? ""}>
        {() => <IconButton icon="external-link" size="xs" iconSize={toolCardMetrics.iconSize}
          accessibilityLabel={"open-tool-file-" + props.call.name}
          tooltip={tr("files.openFile")}
          style={{ alignSelf: "center", width: toolCardHeaderHeight(), height: toolCardHeaderHeight() }}
          onPress={() => void openHeaderFile()} />}
      </If>
    </>}
    leading={
      <If when={activelyRunning()} else={
          <Icon name={waiting() ? "clock" : rejected() ? "shield" : ICON_BY_KIND[kind()]}
            size={toolCardMetrics.iconSize}
            color={rejected() ? stateColor("needs_you") : palette().textSecondary} />
        }>
        <BrandSpinner size={toolCardMetrics.iconSize} color={stateColor("working")} variant="matrix" />
      </If>
    }
    summary={engaged => <>
      <If
        when={Boolean(props.live)}
        else={
          <>
            <Text
              style={{
                ...textStyle(),
                flexShrink: 0,
                maxWidth: "50%",
                color: muted() || !engaged() ? palette().textMuted : palette().text,
                fontWeight: uiFontWeight(toolCardMetrics.titleWeight),
              }}
            >
              {titleLabel()}
            </Text>
            <Text
              style={{
                ...textStyle(),
                flex: 1,
                minWidth: 0,
                color: engaged() ? palette().text : palette().textMuted,
                fontFamily: kind() === "exec" ? fontMono() : undefined,
                textOverflow: filePath() ? "ellipsis-middle" : "ellipsis",
              }}
            >
              {targetLabel()}
            </Text>
          </>
        }
      >
        <MorphSlot
          morphKey={titleLabel}
          mode="rise"
          duration={150}
          style={{ flexShrink: 0, maxWidth: "50%" }}
        >
          <ActiveFlowText
            active={activelyRunning}
            text={titleLabel}
            mutedColor={() => palette().textMuted}
            brightColor={() => palette().text}
            staticColor={() => (muted() || !engaged() ? palette().textMuted : palette().text)}
            style={{ ...textStyle(), fontWeight: uiFontWeight(toolCardMetrics.titleWeight) }}
          />
        </MorphSlot>
        <MorphSlot
          morphKey={() => (targetLabel() ? "filled" : "empty")}
          mode="fade"
          duration={150}
          style={{ flex: 1, minWidth: 0 }}
        >
          <Text style={{ ...textStyle(), width: "100%",
            color: engaged() ? palette().text : palette().textMuted,
            fontFamily: kind() === "exec" ? fontMono() : undefined,
            textOverflow: filePath() ? "ellipsis-middle" : "ellipsis" }}>{targetLabel()}</Text>
        </MorphSlot>
      </If>
      <If when={kind() === "read" ? readRangeOf(props.call) : ""}>
        {range => <Text style={{ ...textStyle(), flexShrink: 0, color: palette().textMuted,
          fontVariant: ["tabular-nums"] }}>{range()}</Text>}
      </If>
      <If when={stats()}>
        {value => <View style={{ flexDirection: "row", flexShrink: 0, gap: space.xs }}>
          <Text style={{ ...textStyle(), color: designControlColors()?.diffAddedMarker ?? palette().success,
            fontVariant: ["tabular-nums"] }}>{"+" + value().added}</Text>
          <Text style={{ ...textStyle(), color: designControlColors()?.diffRemovedMarker ?? palette().danger,
            fontVariant: ["tabular-nums"] }}>{"−" + value().removed}</Text>
        </View>}
      </If>
      <If when={kind() === "computer" && !!resultRecord(props.call.result)?.source_image_reference}>
        <Icon name="image" size={14} color={palette().textMuted} />
      </If>
      <If when={statusText()}>
        {label => <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <Text style={{ ...textStyle(), flexShrink: 0, color: statusColor() }}>{label()}</Text>
        </View>}
      </If>
      <If when={Boolean(props.live) && activelyRunning() && props.call.startedAt !== undefined}>
        <ElapsedDurationText
          startedAt={() => props.call.startedAt}
          active={() => Boolean(props.live) && activelyRunning()}
          minSeconds={2}
          prefix=""
          style={{
            flexShrink: 0,
            color: tintedInk(palette().textMuted, 0.76),
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.35),
          }}
        />
      </If>
    </>}
    body={() => <>
      <ToolBody subagentHeaderAction={subagentHeaderAction()} call={detailedToolCall(props.call)} cardId={props.cardId} kind={kind()}
        owner={{ sessionId: props.sessionId, workspaceId: props.workspaceId, deviceId: props.deviceId }}
        reviewTarget={props.reviewTarget} openFile={openFile} />
      <ToolDetailNotice call={props.call} cardId={props.cardId} />
    </>}
  />;
}

// Keep the collapsed line separate from toolTargetOf: a card's detail can be
// shell output, a whole program, or a preview of arbitrary input.
function activityLine(value: string): string {
  const line = value.slice(0, 256).replace(/\s+/g, " ").trim();
  return line.length > 120 ? line.slice(0, 120).replace(/[\uD800-\uDBFF]$/, "") + "…" : line;
}

function agentActivity(call: ToolCallView): string {
  if (call.name.startsWith("mcp__")) return "";
  const label = inputRecord(call).activity_label ?? call.streamedActivityLabel;
  return typeof label === "string" ? activityLine(label) : "";
}

function toolActivity(call: ToolCallView): string {
  const kind = toolKindOf(call);
  const input = inputRecord(call);
  const verb = toolTitleOf(call, "running", kind);
  switch (kind) {
    case "exec":
      return activityLine(firstStringOf(input, ["description"])) ||
        tr(normalizeToolName(call.name) === "runcode" ? "chat.activity.code" : "chat.activity.command");
    case "read":
    case "write":
    case "edit":
    case "delete":
    case "ls": {
      const file = basename(pathOf(input) ?? "");
      return file && file !== "." ? activityLine(verb + " " + file) : verb;
    }
    case "todo":
      return activityLine(todosOf(input).find(item => item.state === "active")?.text ?? "") || verb;
    case "mcp":
    case "generic":
    case "skill":
      return tr("chat.tool.working");
    default:
      return verb;
  }
}

/**
 * Consecutive non-text process steps (thinking blocks and tool calls with no
 * text between them) folded into one quiet aligned row; expanding reveals each
 * thinking block and tool call in chronological order under a hairline rail.
 */
interface ExploreGroupProps {
  items?: FoldedProcessItem[];
  calls?: ToolCallView[];
  cardId: string;
  stateOf: (call: ToolCallView) => ToolRunState;
  renderThinking?: (item: () => Extract<FoldedProcessItem, { kind: "thinking" }>) => JSX.Element;
  renderTool?: (item: () => Extract<FoldedProcessItem, { kind: "tool" }>, cardId: () => string) => JSX.Element;
  /** Optional live previews that stay visible while the activity group is collapsed. */
  renderLivePreview?: (call: () => ToolCallView) => JSX.Element;
  live?: boolean;
  /** Keep the live turn's trailing group active until the next model round. */
  awaitingNext?: boolean;
  /**
   * Draw the open group's steps inside this card (default). A virtualized
   * transcript passes `false` and lays each step out as a row of its own
   * (`FoldedGroupStep`), so an open group of hundreds of steps never mounts
   * as one cell.
   */
  inlineSteps?: boolean;
}

export function ExploreGroupCard(props: ExploreGroupProps) {
  // For a single window operation, the tool row already provides disclosure.
  // Keep its normal step id when more tools arrive and the group grows.
  const only = computed(() => {
    if (!props.renderTool || props.items?.length !== 1 || isCardExpanded(props.cardId)) return null;
    const item = props.items[0];
    if (item?.kind !== "tool") return null;
    const name = normalizeToolName(item.call.name);
    return name === "computeruse" || name === "analyzeimage" ? item : null;
  });
  const previewItems = computed<FoldedProcessItem[]>(() => {
    const items = props.items ?? (props.calls ?? []).map((call, index) => ({
      kind: "tool" as const,
      key: `tool:${call.id ?? `${index}:${call.name}-${call.detail}`}`,
      call,
    }));
    return items.filter(item => item.kind === "tool" && normalizeToolName(item.call.name) === "write");
  });
  return (
    <>
      <If when={only()} else={<FoldedActivityCard {...props} />}>
        {item => props.renderTool!(item, () => foldedStepCardId(props.cardId, item(), 0))}
      </If>
      <If when={Boolean(props.live && props.renderLivePreview && previewItems().length > 0)}>
        <View style={{ width: "100%", gap: space.xs, paddingTop: space.xs }}>
          <Each of={previewItems()} key={(entry: FoldedProcessItem) => entry.key}>
            {entry => props.renderLivePreview?.(() => (entry() as Extract<FoldedProcessItem, { kind: "tool" }>).call)}
          </Each>
        </View>
      </If>
    </>
  );
}

function FoldedActivityCard(props: ExploreGroupProps) {
  const resolvedItems = computed<FoldedProcessItem[]>(() => {
    if (props.items) return props.items;
    return (props.calls ?? []).map((call, index) => ({
      kind: "tool" as const,
      key: `tool:${call.id ?? `${index}:${call.name}-${call.detail}`}`,
      call,
    }));
  });
  const expanded = computed(() => isCardExpanded(props.cardId));
  const groupStartedAt = computed(() => {
    const first = resolvedItems()[0];
    return first?.kind === "tool" ? first.call.startedAt : first?.startedAt;
  });
  const hasLiveThinking = computed(() =>
    resolvedItems().some(item => item.kind === "thinking" && Boolean(item.live)),
  );
  const waitingApproval = computed(() =>
    resolvedItems().some(item => item.kind === "tool" && props.stateOf(item.call) === "confirmation"),
  );
  const running = computed(() =>
    !waitingApproval() && (props.awaitingNext || hasLiveThinking() ||
      resolvedItems().some(item => item.kind === "tool" && props.stateOf(item.call) === "running")),
  );
  function goalOf(call: ToolCallView): string {
    // RunCode's nested dispatches share the outer program's stated purpose.
    const parent = call.ptcParentId && props.calls?.find(item => item.id === call.ptcParentId);
    return (parent && agentActivity(parent)) || agentActivity(call);
  }
  const activity = computed<ActivityCaption>((): ActivityCaption => {
    const items = resolvedItems();
    let pending: ToolCallView | undefined;
    let finished: ToolCallView | undefined;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.kind !== "tool") continue;
      const call = item.call;
      if (props.stateOf(call) !== "running") {
        finished ??= call;
        continue;
      }
      // A caption belongs to the task, including while it queues. A partial
      // call with no caption yet must not displace the preceding activity.
      const goal = goalOf(call);
      if (!goal && (call.streamingParams || call.status === "queued" || call.status === "waiting")) {
        pending ??= call;
        continue;
      }
      // A parallel sibling may finish first. Give the older call time to
      // settle before showing it again, but still report a long-running one.
      if (goal) return { text: goal, kind: finished ? "resumed" : "active" };
      return { text: toolActivity(call), kind: finished ? "fallback" : "active" };
    }
    if (finished && props.stateOf(finished) === "completed") {
      const goal = goalOf(finished);
      if (goal) return { text: goal, kind: "continuation" };
    }
    if (finished) {
      return { text: tr(hasLiveThinking() ? "state.thinking" : "chat.activity.reviewing"), kind: "fallback" };
    }
    const status = pending && stateLabel("running", pending);
    return { text: status || tr("state.thinking"), kind: "fallback" };
  });

  const counts = computed(() => activityCounts(resolvedItems()));
  const groupKind = computed<"explore" | "exec" | "thinking" | "mixed">(() => {
    const c = counts();
    if (c.totalTools === 0) return "thinking";
    if (c.commands === 0 && c.edits === 0 && c.otherTools === 0) return "explore";
    if (c.reads === 0 && c.searches === 0 && c.edits === 0 && c.otherTools === 0 && c.commands > 0) return "exec";
    return "mixed";
  });

  const computerGroup = computed(() => {
    const calls = props.calls;
    return !!calls?.some(call => normalizeToolName(call.name) === "computeruse") &&
      calls.every(call => ["computeruse", "gettoolspec"].includes(normalizeToolName(call.name)));
  });
  // A reasoning block can share a group with a single action. Keep that
  // block accessible while naming the action in the collapsed header.
  const singleAction = computed(() => computerGroup() && props.calls?.length === 1 ? props.calls[0] : null);
  const settledIcon = computed<IconName>(() => {
    if (computerGroup()) return "monitor";
    switch (groupKind()) {
      case "explore":
        return "compass";
      case "exec":
        return "terminal";
      case "thinking":
        return "bulb";
      default:
        return "layers";
    }
  });

  const headingLabel = computed(() => {
    if (waitingApproval()) return tr("chat.tool.awaitingApproval");
    const action = singleAction();
    if (action) return computerActionLabel(inputRecord(action).action);
    if (computerGroup()) return tr("computerUse.control");
    switch (groupKind()) {
      case "explore":
        return tr("chat.tool.explored");
      case "exec":
        return tr("chat.tool.exec.done");
      case "thinking":
        return tr("chat.thinking");
      default:
        return tr("chat.tool.worked");
    }
  });

  const settledSummaryText = computed(() => {
    if (waitingApproval()) return "";
    const action = singleAction();
    if (action) {
      if (computerStopped(action)) return tr("state.stopped");
      if (props.stateOf(action) === "failed") return tr("state.failed");
      return computerActionTarget(inputRecord(action), action.result) || computerReceiptLabel(resultRecord(action.result) ?? {});
    }
    const c = counts();
    const parts: string[] = [];
    if (c.reads > 0) parts.push(formatPlural(c.reads, "chat.tool.fileOne", "chat.tool.fileOther"));
    if (c.searches > 0) parts.push(formatPlural(c.searches, "chat.tool.searchOne", "chat.tool.searchOther"));
    if (c.commands > 0) parts.push(formatPlural(c.commands, "chat.tool.commandOne", "chat.tool.commandOther"));
    if (c.edits > 0) parts.push(formatPlural(c.edits, "chat.tool.editOne", "chat.tool.editOther"));
    if (c.otherTools > 0) parts.push(formatPlural(c.otherTools, "chat.tool.stepOne", "chat.tool.stepOther"));
    if (c.totalTools === 0 && c.thinkings > 0) {
      parts.push(formatPlural(c.thinkings, "chat.tool.stepOne", "chat.tool.stepOther"));
    }
    return parts.join(", ");
  });

  const useRichInteractiveRow = computed(() => Boolean(props.live) || running() || props.inlineSteps !== false);
  const settledLabels = () => (
    <>
      <Text
        style={{
          flexShrink: 0,
          color: waitingApproval() ? stateColor("needs_you") : palette().text,
          fontSize: textSize(13),
          lineHeight: textLineHeight(13, 18 / 13),
          fontWeight: uiFontWeight("500"),
        }}
      >
        {headingLabel()}
      </Text>
      <Text
        style={{
          flex: 1,
          minWidth: 0,
          color: palette().textMuted,
          fontSize: textSize(13),
          lineHeight: textLineHeight(13, 18 / 13),
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {settledSummaryText()}
      </Text>
    </>
  );

  return (
    <If
      when={useRichInteractiveRow()}
      else={
        <FlowDisclosureRow
          label={`explore-group-${props.cardId}`} expanded={expanded()}
          onPress={() => toggleCard(props.cardId)}
          style={transcriptRowStyle(true)}
          hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
          activeStyle={tactileActiveStyle(0.985)}
          focusVisibleStyle={focusRingStyle()}
        >
          <TranscriptRowIconSlot>
            <Icon name={settledIcon()} size={14} color={palette().textMuted} />
          </TranscriptRowIconSlot>
          {settledLabels()}
          <TranscriptRowChevron expanded={expanded} />
        </FlowDisclosureRow>
      }
    >
      <SmoothDisclosure
        open={() => expanded() && props.inlineSteps !== false}
        contentGap={space.xs}
        content={() => (
          <View
            style={{
              marginLeft: TRANSCRIPT_ROW_RAIL_OFFSET,
              paddingLeft: space.lg,
              borderLeftWidth: 1,
              borderColor: palette().borderSubtle,
              gap: space.hair,
            }}
          >
            <Each
              of={resolvedItems()}
              key={(entry: FoldedProcessItem, index: number) => entry.key || `${entry.kind}-${index}`}
            >
              {(entry, index) => (
                <If
                  when={entry().kind === "thinking"}
                  else={
                    props.renderTool ? (
                      props.renderTool(
                        () => entry() as Extract<FoldedProcessItem, { kind: "tool" }>,
                        () => foldedStepCardId(props.cardId, entry(), index()),
                      )
                    ) : (
                      <ToolCard
                        call={(entry() as Extract<FoldedProcessItem, { kind: "tool" }>).call}
                        status={props.stateOf((entry() as Extract<FoldedProcessItem, { kind: "tool" }>).call)}
                        cardId={foldedStepCardId(props.cardId, entry(), index())}
                        live={props.live}
                      />
                    )
                  }
                >
                  {props.renderThinking?.(() => entry() as Extract<FoldedProcessItem, { kind: "thinking" }>)}
                </If>
              )}
            </Each>
          </View>
        )}
      >
        <FlowDisclosureRow
          label={`explore-group-${props.cardId}`} expanded={expanded()}
          onPress={() => toggleCard(props.cardId)}
          style={transcriptRowStyle(true)}
          hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
          activeStyle={tactileActiveStyle(0.985)}
          focusVisibleStyle={focusRingStyle()}
        >
          <MorphSlot
            morphKey={() => (running() ? "running" : settledIcon())}
            mode="scale"
            duration={MOTION_DURATION.fast}
          >
            <TranscriptRowIconSlot>
              <If when={running()} else={<Icon name={settledIcon()} size={14} color={palette().textMuted} />}>
                <BrandSpinner size={12} color={stateColor("working")} variant="matrix" />
              </If>
            </TranscriptRowIconSlot>
          </MorphSlot>
          <MorphSlot
            morphKey={() => running() ? "running" : waitingApproval() ? "approval" : "settled"}
            duration={MOTION_DURATION.contentSwap}
            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm }}
          >
            <If when={running()} else={settledLabels()}>
              <ActivityFlowText
                caption={activity}
                style={{
                  fontSize: textSize(13),
                  lineHeight: textLineHeight(13, 18 / 13),
                  fontWeight: uiFontWeight("500"),
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              />
            </If>
          </MorphSlot>
          <If when={expanded() && Boolean(props.live) && running() && groupStartedAt() !== undefined}>
            <ElapsedDurationText
              startedAt={groupStartedAt}
              active={running}
              minSeconds={2}
              style={{
                flexShrink: 0,
                color: tintedInk(palette().textMuted, 0.72),
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.35),
                fontVariant: ["tabular-nums"],
              }}
            />
          </If>
          <TranscriptRowChevron expanded={expanded} />
        </FlowDisclosureRow>
      </SmoothDisclosure>
    </If>
  );
}

/** The card id of one step inside a folded group, shared by the inline and the row layout. */
export function foldedStepCardId(groupCardId: string, entry: FoldedProcessItem, index: number): string {
  if (entry.kind !== "tool") return `${groupCardId}|${entry.key}`;
  return `${groupCardId}|${entry.call.id ?? `${index}:${entry.call.name}`}`;
}

/**
 * One step of an open folded group, laid out as its own transcript row: the
 * same hairline rail and indent as the inline layout, with the gap above the
 * step drawn inside the rail so the line stays continuous from row to row.
 */
export function FoldedGroupStep(props: {
  entry: FoldedProcessItem;
  groupCardId: string;
  index: number;
  first: boolean;
  stateOf: (call: ToolCallView) => ToolRunState;
  /** The row's own node, for a transcript that measures where the group's first step landed. */
  viewRef?: (el: ViewRef | null) => void;
  renderThinking?: (item: () => Extract<FoldedProcessItem, { kind: "thinking" }>) => JSX.Element;
  renderTool?: (item: () => Extract<FoldedProcessItem, { kind: "tool" }>, cardId: () => string) => JSX.Element;
}) {
  const thinkingEntry = () => (props.entry.kind === "thinking" ? props.entry : null);
  const toolEntry = () => (props.entry.kind === "tool" ? props.entry : null);
  return (
    <View
      ref={node => props.viewRef?.(node)}
      style={{
        marginLeft: TRANSCRIPT_ROW_RAIL_OFFSET,
        paddingLeft: space.lg,
        paddingTop: props.first ? 0 : space.hair,
        borderLeftWidth: 1,
        borderColor: palette().borderSubtle,
      }}
    >
      <If when={thinkingEntry()}>
        {item => props.renderThinking?.(item)}
      </If>
      <If when={toolEntry()}>
        {item =>
          props.renderTool ? (
            props.renderTool(
              item,
              () => foldedStepCardId(props.groupCardId, item(), props.index),
            )
          ) : (
            <ToolCard
              call={item().call}
              status={props.stateOf(item().call)}
              cardId={foldedStepCardId(props.groupCardId, item(), props.index)}
            />
          )
        }
      </If>
    </View>
  );
}

/** Run state of a persisted call, from its own status and result. */
export function persistedToolState(call: ToolCallView): ToolRunState {
  const status = (call.status ?? "").toLowerCase();
  if (status === "cancelled" || status === "rejected" || status === "interrupted") return "cancelled";
  if (toolAwaitsApproval(status)) return "confirmation";
  if (call.success === false || Boolean(call.error) || status === "failed" || status === "error") return "failed";
  if (
    status === "running" ||
    status === "in_progress" ||
    status === "inprogress" ||
    status === "pending" ||
    status === "streaming" ||
    status === "queued" ||
    status === "waiting"
  ) {
    return "running";
  }
  return "completed";
}

export { statusTone };

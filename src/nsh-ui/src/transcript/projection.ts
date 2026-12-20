// Pure transcript projection: converts persisted turns + active live/pending
// turn state into flat virtualized `<List>` rows with stable cell keys across
// live streaming -> persisted settle handoff.

import type { SteeringBubble } from "../steeringBubbles";
import type { TranscriptTurnView } from "../api";
import {
  getLiveRoundText,
  getLiveRoundThinking,
  getSecondaryLiveRoundText,
  getSecondaryLiveRoundThinking,
  hasLiveRoundTailText,
  hasLiveRoundText,
  hasLiveRoundTextRange,
  hasLiveRoundThinking,
  hasSecondaryLiveRoundTailText,
  hasSecondaryLiveRoundText,
  hasSecondaryLiveRoundThinking,
  hasVisibleTextFrom,
  liveToolToCallView,
  type LiveModelRound,
  type LiveSteeredMessage,
  type LiveTurnState,
} from "../agentEvents";
import {
  foldNonTextRuns,
  turnFailureOf,
  turnItems,
  turnParts,
  type FoldedProcessItem,
  type SubagentCardGroup,
  type ToolCallView,
  type TranscriptItem,
  type TurnFailure,
  type TurnPart,
} from "../format";
import { sessionReferenceDraft, type SessionReferenceDraft } from "../sessionReferences";
import type { PendingTurnState } from "../state";
import { createSubagentCharacterIndex } from "../subagentIdentity";
import { space } from "../theme";
import { publishedFigure } from "../toolDetailStore";
import {
  canonicalVisualizePath,
  extractVisualizeDirectives,
  hasVisualizeDirective,
  stripVisualizeDirectives,
  type InlineFigureDirective,
} from "../ui/markdown";
import { isCardExpanded, persistedToolState } from "../ui/toolCards";

/** Gap above every row within a turn. `<List>` gap stays 0 so open group steps sit closer. */
export const TRANSCRIPT_ROW_GAP = 8;

/**
 * Constant gap above every turn's opening row. Keeping it position-independent
 * (never toggling `0 -> 16` when earlier turns prepend) guarantees immutable
 * row references for NSH `<List>` suffix diffing and zero layout shift under
 * `maintainVisibleContentPosition`.
 */
export const TRANSCRIPT_TURN_GAP = TRANSCRIPT_ROW_GAP + space.sm;

/**
 * Stable constant estimate handed to `<List estimatedItemSize>`. Keeping it
 * fixed prevents virtualized layout invalidation whenever rows are added or
 * live content settles.
 */
export const TRANSCRIPT_ESTIMATED_ITEM_SIZE = 120;

export interface UserImage {
  id: string;
  name: string;
  dataUrl?: string;
  imagePath?: string;
}

export interface TurnRow {
  key: string;
  sessionKey: string | null;
  turn: unknown;
  ephemeral?: boolean;
  accessibilityLabel?: string;
  cardPrefix?: string;
}

/** Ordinary panes use their fine-grained channels; ephemeral panes supply their own rounds. */
export type LivePane = 0 | 1 | (() => LiveModelRound[]);

export type LiveTextBlock = { kind: "liveText"; key: string; roundId: string; start: number; end?: number };

export type LiveDisplayBlock =
  | LiveTextBlock
  | Extract<FoldedProcessItem, { kind: "thinking" }>
  | { kind: "explore"; key: string; items: FoldedProcessItem[]; calls: ToolCallView[] }
  | SubagentCardGroup;

export interface ResolvedLiveUserPrompt {
  text: string;
  agentType?: string;
  images: UserImage[];
  referenceDraft?: SessionReferenceDraft;
  createdAt?: number;
}

/**
 * Flat virtualized row rendered inside NSH `<List>`. Flattening each turn's
 * user bubble, individual assistant items (text / thinking / tool / explore),
 * the steps of every open folded group, figures, failure notice, file changes,
 * and footer into independent list cells guarantees that even a single
 * 1,200-tool agent turn only mounts cells near the viewport.
 */
export type TranscriptBlockRow =
  | {
      kind: "user";
      agentType?: string;
      key: string;
      turnKey: string;
      turnId: string;
      partKey: string;
      text: string;
      timestamp?: number;
      images: UserImage[];
      referenceDraft?: SessionReferenceDraft;
      historyAction?: { sessionKey: string; turnIndex: number };
      showCopy?: boolean;
      live?: boolean;
      accessibilityLabel?: string;
      topGap: number;
    }
  | {
      kind: "text";
      key: string;
      turnKey: string;
      turnId: string;
      sessionKey: string | null;
      transcriptTurn?: TranscriptTurnView;
      itemKey: string;
      text?: string;
      liveSlice?: {
        pane: LivePane;
        roundId: string;
        start: number;
        end?: number;
      };
      live: boolean;
      preserveFullReply: boolean;
      topGap: number;
    }
  | {
      kind: "item";
      key: string;
      turnKey: string;
      turnId: string;
      sessionKey: string | null;
      transcriptTurn?: TranscriptTurnView;
      item: TranscriptItem;
      preserveFullReply: boolean;
      live?: boolean;
      cardPrefix?: string;
      awaitingNext?: boolean;
      topGap: number;
    }
  | {
      kind: "groupStep";
      key: string;
      turnKey: string;
      turnId: string;
      sessionKey: string | null;
      groupCardId: string;
      entry: FoldedProcessItem;
      index: number;
      first: boolean;
      live?: boolean;
      cardPrefix?: string;
      topGap: number;
    }
  | {
      kind: "figures";
      key: string;
      turnKey: string;
      turnId: string;
      sessionKey: string | null;
      transcriptTurn?: TranscriptTurnView;
      figures: InlineFigureDirective[];
      live?: boolean;
      topGap: number;
    }
  | {
      kind: "failure";
      key: string;
      turnKey: string;
      turnId: string;
      turn: unknown;
      failure: TurnFailure;
      live?: boolean;
      topGap: number;
    }
  | {
      kind: "fileChanges";
      key: string;
      turnKey: string;
      turnId: string;
      changes: NonNullable<TranscriptTurnView["fileChanges"]>;
      live?: boolean;
      topGap: number;
    }
  | {
      kind: "footer";
      key: string;
      turnKey: string;
      turnId: string;
      turn?: unknown;
      whiteboardSessionKey?: string;
      attachedWhiteboard?: boolean;
      live?: boolean;
      ephemeral?: boolean;
      liveMode?: "waiting" | "reserve";
      waitingAccessibilityLabel?: string;
      waitingEnterDelay?: number;
      waitingStartedAt?: () => number | undefined;
      topGap: number;
    };

export interface TranscriptBlockProjection {
  rows: TranscriptBlockRow[];
  /** Count of rows excluding expanded `groupStep` children (invariant across fold toggles). */
  structuralRowCount: number;
  /** Key of the trailing non-`groupStep` row (detects tail swaps without reacting to fold toggles). */
  lastStructuralRowKey: string;
  railTurnRows: TurnRow[];
  firstIndexByTurnKey: Map<string, number>;
  firstIndexByTurnId: Map<string, number>;
}

export interface LiveTurnProjectionInput {
  pane: LivePane;
  sessionKeyId: string | null;
  liveTurnId: string;
  pendingTurnId: string;
  userPrompt: ResolvedLiveUserPrompt;
  /**
   * When Turn N is still settling in `liveTurn` while Turn N+1 has already been
   * submitted in `pendingTurnState` (distinct turnIds), project Turn N+1 as its
   * own trailing pending turn so neither turn's prompt overwrites the other.
   */
  trailingPendingTurn?: {
    turnId: string;
    userPrompt: ResolvedLiveUserPrompt;
    awaitingResponse: boolean;
    waitingStartedAt: () => number | undefined;
  };
  steeringBubbles?: readonly SteeringBubble[];
  steeredMessages?: readonly LiveSteeredMessage[];
  liveDisplayBlocks: ReadonlyArray<LiveDisplayBlock>;
  awaitingResponse: boolean;
  trailingGroupAwaitingNext: boolean;
  waitingStartedAt: () => number | undefined;
  reserveFooterSpace: boolean;
  cardPrefix: string;
  ephemeral?: boolean;
  accessibilityLabel?: string;
  waitingAccessibilityLabel?: string;
}

export function turnKeyOf(turn: unknown): string {
  if (!turn || typeof turn !== "object") return "";
  const record = turn as Record<string, unknown>;
  const id = record.turnId ?? record.turn_id ?? record.id;
  return typeof id === "string" ? id : "";
}

export function turnTimestampOf(turn: unknown): number | undefined {
  if (!turn || typeof turn !== "object") return undefined;
  const candidate =
    (turn as Partial<TranscriptTurnView>).user?.timestampMs ??
    (turn as Partial<TranscriptTurnView>).startTimeMs;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
}

export function turnPartKey(turn: unknown, part: { role: string; text: string }): string {
  return `${turnKeyOf(turn)}|${part.role}|${part.text}`;
}

export function userPartsOf(turn: unknown): TurnPart[] {
  return turnParts(turn).filter(part => part.role === "user");
}

export function userImagesOf(turn: unknown): UserImage[] {
  if (!turn || typeof turn !== "object") return [];
  const images = (turn as Partial<TranscriptTurnView>).user?.images;
  if (!Array.isArray(images)) return [];
  return images.map((image, index) => ({
    id: `${image.name}-${index}`,
    name: image.name,
    ...(image.dataUrl ? { dataUrl: image.dataUrl } : {}),
    ...(image.imagePath ? { imagePath: image.imagePath } : {}),
  }));
}

export function turnReferenceDraft(turn: unknown): SessionReferenceDraft | undefined {
  const view = turn as
    | (Partial<TranscriptTurnView> & { userMessage?: { metadata?: { composerPresentation?: unknown } } })
    | null;
  return sessionReferenceDraft(view?.user?.composerPresentation ?? view?.userMessage?.metadata?.composerPresentation);
}

export function thinkingPartsOf(turn: unknown): TurnPart[] {
  return turnParts(turn).filter(part => part.role === "thinking");
}

export function responsePartsOf(turn: unknown): TurnPart[] {
  return turnParts(turn).filter(part => part.role !== "user" && part.role !== "thinking");
}

/**
 * Collapses Markdown prose into a clean single-line plain-text excerpt for
 * compact previews (`TurnJumpRail` hover card & group picker) without raw
 * formatting markers (`**`, `` ` ``, `#`, `[label](url)`, fenced backticks).
 */
export function plainMarkdownExcerpt(text: string, maxChars: number): string {
  const cleaned = stripVisualizeDirectives(text)
    .replace(/```[a-zA-Z0-9_+-]*\s*/g, " ")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, " ")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~)([^*_~]+)\1/g, "$2")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

export function turnFileChangesOf(turn: unknown): NonNullable<TranscriptTurnView["fileChanges"]> {
  if (!turn || typeof turn !== "object") return [];
  const changes = (turn as { fileChanges?: TranscriptTurnView["fileChanges"] }).fileChanges;
  return Array.isArray(changes) ? changes : [];
}

/** `publishedFigures` as entries: the transcript sends an array; a map (older records) also reads. */
function publishedFigureEntries(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>).map(([uri, value]) =>
      value && typeof value === "object" ? { uri, ...(value as Record<string, unknown>) } : { uri },
    );
  }
  return [];
}

/** Read the source from this turn object, even if another device reuses its turn ID and URI. */
export function figureSourceOf(turn: TranscriptTurnView | undefined, path: string): string | undefined {
  if (!turn) return undefined;
  const entries = publishedFigureEntries(turn.publishedFigures ?? (turn as { published_figures?: unknown }).published_figures);
  for (const entry of entries) {
    const item = entry as { uri?: string; source?: string } | null;
    if (typeof item?.uri === "string" && canonicalVisualizePath(item.uri.trim()) === path && typeof item.source === "string") return item.source;
  }
  return undefined;
}

/** Reads any backend-projected `publishedFigures` attached to a turn that weren't already emitted inline. */
export function publishedFiguresOf(turn: unknown): InlineFigureDirective[] {
  if (!turn || typeof turn !== "object") return [];
  const record = turn as Record<string, unknown>;
  const raw = publishedFigureEntries(record.publishedFigures ?? record.published_figures);
  const inlinePaths = new Set<string>();
  for (const part of turnParts(turn)) {
    if (part.role === "assistant" && hasVisualizeDirective(part.text)) {
      for (const fig of extractVisualizeDirectives(part.text).figures) inlinePaths.add(fig.path);
    }
  }
  const figures: InlineFigureDirective[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const path =
      typeof item.uri === "string"
        ? canonicalVisualizePath(item.uri.trim())
        : typeof item.path === "string"
          ? canonicalVisualizePath(item.path.trim())
          : "";
    if (!path || inlinePaths.has(path)) continue;
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : undefined;
    if (typeof item.uri === "string" && !title && !publishedFigure(turn as TranscriptTurnView, path)) continue;
    inlinePaths.add(path);
    const base = path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;
    const slug = base.replace(/\.html?$/i, "") || "figure";
    const source = typeof item.source === "string" && item.source ? item.source : undefined;
    figures.push({ path, slug, ...(title ? { title } : {}), ...(source ? { source } : {}) });
  }
  return figures;
}

/** O(items) structural fingerprint so unchanged turns keep referential identity across reloads. */
export function turnSignature(turn: unknown): string {
  if (!turn || typeof turn !== "object") return String(turn ?? "");
  const view = turn as Partial<TranscriptTurnView> & { published_figures?: TranscriptTurnView["publishedFigures"] };
  const userText = view.user?.text ?? "";
  const userImages = Array.isArray(view.user?.images) ? view.user.images.length : 0;
  const items = Array.isArray(view.items) ? view.items : [];
  const figures = view.publishedFigures ?? view.published_figures;
  const parts: string[] = [
    String(view.turnId ?? ""),
    String(view.turnIndex ?? ""),
    String(view.agentType ?? ""),
    String(view.status ?? ""),
    view.settled ? "1" : "0",
    String(view.assistantTimestampMs ?? ""),
    String(view.durationMs ?? ""),
    String(view.effectiveModel ?? ""),
    String(view.timing?.ttftMs ?? ""),
    String(view.timing?.modelTimeMs ?? ""),
    String(view.error ?? ""),
    `${userText.length}:${userText.slice(0, 24)}:${userText.slice(-16)}:${userImages}`,
    String(view.tokenUsage?.inputTokens ?? ""),
    String(view.tokenUsage?.outputTokens ?? ""),
    String(view.tokenUsage?.totalTokens ?? ""),
    String(view.tokenUsage?.cachedTokens ?? ""),
    `${view.recovery?.status ?? ""}:${view.recovery?.executionGeneration ?? ""}`,
    Array.isArray(figures) ? figures.map(f => `${f?.uri}:${f?.contentBytes}`).join("|") : "",
    String(items.length),
  ];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === "text" || item.kind === "thinking") {
      const len = item.text.length;
      parts.push(`${item.kind[0]}:${item.id ?? i}:${len}:${item.text.slice(-16)}`);
    } else if (item.kind === "tool") {
      const tool = item.tool;
      const resultTag =
        tool.result === undefined || tool.result === null
          ? "0"
          : typeof tool.result === "string"
            ? `s${tool.result.length}`
            : "o";
      parts.push(
        `T:${tool.id ?? i}:${tool.name}:${tool.status ?? ""}:${tool.success ?? ""}:${tool.durationMs ?? ""}:${tool.error?.length ?? 0}:${tool.subagentSessionId ?? ""}:${tool.subagentModelId ?? ""}:${tool.subagentItems?.length ?? 0}:${resultTag}`,
      );
    }
  }
  return parts.join("|");
}

export function livePaneText(pane: LivePane, roundId: string): string {
  return typeof pane === "function"
    ? pane().find(round => round.roundId === roundId)?.text ?? ""
    : pane === 1
      ? getSecondaryLiveRoundText(roundId)
      : getLiveRoundText(roundId);
}

export function livePaneThinking(pane: LivePane, roundId: string): string {
  return typeof pane === "function"
    ? pane().find(round => round.roundId === roundId)?.thinking ?? ""
    : pane === 1
      ? getSecondaryLiveRoundThinking(roundId)
      : getLiveRoundThinking(roundId);
}

export function livePaneHasText(pane: LivePane, round: LiveModelRound): boolean {
  return typeof pane === "function"
    ? hasVisibleTextFrom(round.text)
    : pane === 1
      ? hasSecondaryLiveRoundText(round.roundId)
      : hasLiveRoundText(round.roundId);
}

export function livePaneHasTailText(pane: LivePane, round: LiveModelRound): boolean {
  return typeof pane === "function"
    ? hasVisibleTextFrom(round.text, Math.max(0, ...round.tools.map(tool => tool.textOffset ?? 0)))
    : pane === 1
      ? hasSecondaryLiveRoundTailText(round.roundId)
      : hasLiveRoundTailText(round.roundId);
}

function livePaneHasTextRange(pane: LivePane, round: LiveModelRound, start: number, end: number): boolean {
  return typeof pane === "function"
    ? hasVisibleTextFrom(round.text, start, end)
    : hasLiveRoundTextRange(pane, round.roundId, start, end);
}

/**
 * Resolves the user prompt for the active live/pending turn from all available
 * sources in priority order: optimistic pending submission -> live event state
 * -> unsettled persisted turn record. Guarantees that filtering `liveTurnId`
 * out of persisted rows can never leave the user bubble missing.
 */
export function resolveLiveUserPrompt(args: {
  pending: PendingTurnState | null;
  pendingMatches: boolean;
  live: LiveTurnState | null;
  liveMatches: boolean;
  persistedTurns: ReadonlyArray<unknown>;
  imageIdPrefix: string;
}): ResolvedLiveUserPrompt {
  const pending = args.pendingMatches ? args.pending : null;
  const live = args.liveMatches ? args.live : null;
  const targetTurnId = live?.turnId || pending?.turnId || "";
  const persistedMatch =
    targetTurnId ? args.persistedTurns.find(turn => turnKeyOf(turn) === targetTurnId) : undefined;

  const pendingImages: UserImage[] = (pending?.images ?? []).map((img, idx) => ({
    id: img.id || `${args.imageIdPrefix}-${idx}`,
    name: img.name,
    ...(img.dataUrl ? { dataUrl: img.dataUrl } : {}),
    ...(img.imagePath ? { imagePath: img.imagePath } : {}),
  }));
  const persistedImages = persistedMatch ? userImagesOf(persistedMatch) : [];
  const images = pendingImages.length > 0 ? pendingImages : persistedImages;

  const persistedText = persistedMatch ? userPartsOf(persistedMatch)[0]?.text ?? "" : "";
  const text = pending?.userText || live?.userText || persistedText || "";
  const agentType = live?.agentType ?? (persistedMatch as TranscriptTurnView | undefined)?.agentType ?? pending?.agentType;

  const referenceDraft = pending?.referenceDraft ?? (persistedMatch ? turnReferenceDraft(persistedMatch) : undefined);
  const createdAt = pending?.createdAt ?? (persistedMatch ? turnTimestampOf(persistedMatch) : undefined);

  return {
    text,
    images,
    ...(agentType ? { agentType } : {}),
    ...(referenceDraft ? { referenceDraft } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

/**
 * Projects live rounds through the exact same `foldNonTextRuns` rule `turnItems`
 * uses on settle, reading only coarse structural signals so steady-state token
 * streaming never recomputes the block list.
 */
export function buildLiveDisplayBlocks(rounds: LiveModelRound[], pane: LivePane = 0): LiveDisplayBlock[] {
  const singleRound = rounds.length === 1;
  const raw: Array<LiveTextBlock | FoldedProcessItem> = [];
  for (const round of rounds) {
    const hasThinking =
      typeof pane === "function"
        ? hasVisibleTextFrom(round.thinking)
        : pane === 1
          ? hasSecondaryLiveRoundThinking(round.roundId)
          : hasLiveRoundThinking(round.roundId);
    const hasText = livePaneHasText(pane, round);
    const hasTailText = livePaneHasTailText(pane, round);
    if (hasThinking) {
      raw.push({
        kind: "thinking",
        key: round.roundId === "__default__" || singleRound ? "live-thinking" : `live-thinking-${round.roundId}`,
        text: "",
        roundId: round.roundId,
        startedAt: round.thinkingStartedAt ?? undefined,
        ...(round.reasoningKind ? { reasoningKind: round.reasoningKind } : {}),
        live: !round.completed && !round.thinkingEnded && !hasText && round.tools.length === 0,
      });
    }
    let cursor = 0;
    let segment = 0;
    for (const tool of round.tools) {
      const offset = Math.max(cursor, tool.textOffset ?? 0);
      if (offset > cursor) {
        if (hasText && livePaneHasTextRange(pane, round, cursor, offset)) {
          raw.push({
            kind: "liveText",
            key: `live-text-${round.roundId}-${segment}`,
            roundId: round.roundId,
            start: cursor,
            end: offset,
          });
          segment += 1;
        }
        cursor = offset;
      }
      raw.push({ kind: "tool", key: `tool:${tool.toolId}`, call: liveToolToCallView(tool) });
    }
    if ((cursor === 0 && hasText) || (cursor > 0 && hasTailText)) {
      raw.push({
        kind: "liveText",
        key: `live-text-${round.roundId}-${segment}`,
        roundId: round.roundId,
        start: cursor,
      });
    }
  }
  return foldNonTextRuns(raw, (entry): entry is LiveTextBlock => entry.kind === "liveText");
}

export function shouldReserveLiveFooterSpace(
  settling: boolean,
  blocks: ReadonlyArray<LiveDisplayBlock>,
): boolean {
  if (blocks.length === 0) return false;
  if (settling) return true;
  return blocks[blocks.length - 1]?.kind === "liveText";
}

export function liveBlocksHaveActiveMotion(
  blocks: ReadonlyArray<LiveDisplayBlock>,
  rounds: ReadonlyArray<LiveModelRound>,
  pane: LivePane,
): boolean {
  for (const block of blocks) {
    if (block.kind === "thinking" && block.live) return true;
    if (block.kind === "explore") {
      for (const entry of block.items) {
        if (entry.kind === "thinking" && entry.live) return true;
        if (entry.kind === "tool" && persistedToolState(entry.call) === "running") return true;
      }
    } else if (block.kind === "subagents") {
      if (block.calls.some(call => persistedToolState(call) === "running")) return true;
    }
  }
  const latestRound = rounds[rounds.length - 1];
  if (latestRound && !latestRound.completed) {
    const hasText = livePaneHasText(pane, latestRound);
    const hasTailText = livePaneHasTailText(pane, latestRound);
    if (latestRound.tools.length === 0 ? hasText : hasTailText) return true;
  }
  return false;
}

export function liveBlocksAwaitApproval(blocks: ReadonlyArray<LiveDisplayBlock>): boolean {
  for (const block of blocks) {
    if (block.kind === "explore") {
      if (block.items.some(entry => entry.kind === "tool" && persistedToolState(entry.call) === "confirmation")) {
        return true;
      }
    } else if (block.kind === "subagents") {
      if (block.calls.some(call => persistedToolState(call) === "confirmation")) {
        return true;
      }
    }
  }
  return false;
}

export function liveWaitingPlacement(
  working: boolean,
  blocks: ReadonlyArray<LiveDisplayBlock>,
  rounds: ReadonlyArray<LiveModelRound>,
  pane: LivePane,
): "none" | "trailing-group" | "indicator" {
  if (!working) return "none";
  if (liveBlocksAwaitApproval(blocks)) return "none";
  if (liveBlocksHaveActiveMotion(blocks, rounds, pane)) return "none";
  if (blocks.length > 0 && blocks[blocks.length - 1]!.kind === "explore") return "trailing-group";
  return "indicator";
}

type CachedTurnBlocks = {
  turnKey: string;
  openGroups: string;
  preserveFullReply: boolean;
  blocks: TranscriptBlockRow[];
};

const cachedPrimaryTurnBlocks = new WeakMap<object, CachedTurnBlocks>();
const cachedSecondaryTurnBlocks = new WeakMap<object, CachedTurnBlocks>();
const cachedEphemeralTurnBlocks = new WeakMap<object, CachedTurnBlocks>();

export function blocksForSingleTurn(
  turnRow: TurnRow,
  isSecondary: boolean,
  liveStreamedTurnIds: ReadonlySet<string>,
): TranscriptBlockRow[] {
  const turn = turnRow.turn;
  const ephemeral = Boolean(turnRow.ephemeral);
  const cache = ephemeral
    ? cachedEphemeralTurnBlocks
    : isSecondary
      ? cachedSecondaryTurnBlocks
      : cachedPrimaryTurnBlocks;
  const prefix = turnRow.cardPrefix ?? (isSecondary ? "sec-" : "");
  const turnId = turnKeyOf(turn);
  const preserveFullReply = ephemeral || liveStreamedTurnIds.has(turnId);
  const items = turnItems(turn);
  const openGroups = items
    .filter(item => item.kind === "explore" && isCardExpanded(ephemeral && prefix ? `${prefix}${item.key}` : item.key))
    .map(item => item.key)
    .join("\n");
  if (turn && typeof turn === "object") {
    const hit = cache.get(turn);
    if (
      hit &&
      hit.turnKey === turnRow.key &&
      hit.openGroups === openGroups &&
      hit.preserveFullReply === preserveFullReply
    ) {
      return hit.blocks;
    }
  }

  const turnKey = turnRow.key;
  const transcriptTurn =
    turn && typeof turn === "object" && Array.isArray((turn as TranscriptTurnView).publishedFigures)
      ? (turn as TranscriptTurnView)
      : undefined;
  const blocks: TranscriptBlockRow[] = [];
  const userParts = userPartsOf(turn);
  const referenceDraft = turnReferenceDraft(turn);
  const images = userImagesOf(turn);
  const timestamp = turnTimestampOf(turn);
  const view = turn as Partial<TranscriptTurnView> | null;
  const turnIndex = view?.turnIndex;
  const historyAction = !ephemeral && view?.kind === "user_dialog" && view.settled && view.status !== "failed" &&
    turnRow.sessionKey && typeof turnIndex === "number" && Number.isSafeInteger(turnIndex) && turnIndex >= 0
    ? { sessionKey: turnRow.sessionKey, turnIndex }
    : undefined;

  userParts.forEach((part, index) => {
    blocks.push({
      kind: "user",
      key: `${turnKey}|u:${index}`,
      turnKey,
      turnId,
      partKey: `${prefix}${turnPartKey(turn, part)}`,
      text: part.text,
      ...(index === 0 && view?.agentType ? { agentType: view.agentType } : {}),
      timestamp,
      images,
      ...(index === 0 && referenceDraft ? { referenceDraft } : {}),
      ...(index === 0 && historyAction ? { historyAction } : {}),
      ...(index === 0 && turnRow.accessibilityLabel ? { accessibilityLabel: turnRow.accessibilityLabel } : {}),
      topGap: 0,
    });
  });

  const seenItemKeys = new Set<string>();
  let textOrdinal = 0;
  let thinkingOrdinal = 0;
  items.forEach((item, index) => {
    const topGap = TRANSCRIPT_ROW_GAP + (index === 0 && userParts.length > 0 ? space.xs : 0);
    if (item.kind === "text") {
      const key = `${turnKey}|text:${textOrdinal}`;
      textOrdinal += 1;
      blocks.push({
        kind: "text",
        key,
        turnKey,
        turnId,
        sessionKey: turnRow.sessionKey,
        transcriptTurn,
        itemKey: item.key,
        text: item.text,
        live: false,
        preserveFullReply,
        topGap,
      });
      return;
    }
    const rawKey =
      item.kind === "thinking" ? `${turnKey}|thinking:${thinkingOrdinal++}` : `${turnKey}|${item.key}`;
    const key = seenItemKeys.has(rawKey) ? `${rawKey}#${index}` : rawKey;
    seenItemKeys.add(key);
    blocks.push({
      kind: "item",
      key,
      turnKey,
      turnId,
      sessionKey: turnRow.sessionKey,
      transcriptTurn,
      item,
      preserveFullReply,
      live: false,
      ...(ephemeral && prefix ? { cardPrefix: prefix } : {}),
      topGap,
    });
    const groupCardId = ephemeral && prefix ? `${prefix}${item.key}` : item.key;
    if (item.kind === "explore" && isCardExpanded(groupCardId)) {
      item.items.forEach((entry, stepIndex) => {
        blocks.push({
          kind: "groupStep",
          key: `${key}|step:${entry.key || stepIndex}`,
          turnKey,
          turnId,
          sessionKey: turnRow.sessionKey,
          groupCardId,
          entry,
          index: stepIndex,
          first: stepIndex === 0,
          live: false,
          ...(ephemeral && prefix ? { cardPrefix: prefix } : {}),
          topGap: stepIndex === 0 ? space.xs : 0,
        });
      });
    }
  });

  const figures = publishedFiguresOf(turn);
  if (figures.length > 0) {
    blocks.push({
      kind: "figures",
      key: `${turnKey}|figures`,
      turnKey,
      turnId,
      sessionKey: turnRow.sessionKey,
      transcriptTurn,
      figures,
      topGap: TRANSCRIPT_ROW_GAP,
    });
  }

  const failure = turnFailureOf(turn);
  if (failure) {
    blocks.push({
      kind: "failure",
      key: `${turnKey}|failure`,
      turnKey,
      turnId,
      turn,
      failure,
      topGap: TRANSCRIPT_ROW_GAP + space.xs,
    });
  }

  const fileChanges = turnFileChangesOf(turn);
  if (fileChanges.length > 0) {
    blocks.push({
      kind: "fileChanges",
      key: `${turnKey}|fileChanges`,
      turnKey,
      turnId,
      changes: fileChanges,
      topGap: TRANSCRIPT_ROW_GAP + space.xs,
    });
  }

  if (items.length > 0 || (ephemeral && !failure)) {
    const attachedWhiteboard = userParts.some(part => /\.openbitfun\/whiteboards\/[a-f0-9]{64}-snapshot-/.test(part.text));
    const ranTools = items.some(
      item =>
        (item.kind === "explore" && item.calls.length > 0) ||
        (item.kind === "subagents" && item.calls.length > 0),
    );
    blocks.push({
      kind: "footer",
      key: `${turnKey}|footer`,
      turnKey,
      turnId,
      turn,
      ...(!ephemeral && turnRow.sessionKey && (attachedWhiteboard || ranTools)
        ? { whiteboardSessionKey: turnRow.sessionKey, attachedWhiteboard }
        : {}),
      live: false,
      ...(ephemeral ? { ephemeral: true } : {}),
      topGap: TRANSCRIPT_ROW_GAP,
    });
  }

  if (blocks.length > 0) {
    blocks[0]!.topGap = TRANSCRIPT_TURN_GAP;
  }

  if (turn && typeof turn === "object") {
    cache.set(turn, { turnKey, openGroups, preserveFullReply, blocks });
  }
  return blocks;
}

/**
 * Projects the active live/pending turn into the exact same `TranscriptBlockRow`
 * model and cell keys as `blocksForSingleTurn`, so settling a turn hands off
 * every mounted `<List>` cell (`user`, `text`, `thinking`, `explore`, `footer`)
 * in place with zero unmount, zero `<TextView>` teardown, and zero flash.
 */
export function blocksForLiveTurn(
  input: LiveTurnProjectionInput,
): { turnRow: TurnRow; blocks: TranscriptBlockRow[] } | null {
  const { text: userText, images: userImages, referenceDraft, createdAt } = input.userPrompt;
  const hasUser = Boolean(userText) || userImages.length > 0 || Boolean(referenceDraft?.references.length);
  const steered = input.steeredMessages ?? [];
  const hasDisplay = input.liveDisplayBlocks.length > 0;
  if (!hasUser && steered.length === 0 && !hasDisplay && !input.awaitingResponse && !input.reserveFooterSpace) {
    return null;
  }

  const turnId = input.liveTurnId || input.pendingTurnId || "";
  const sessionKeyId = input.sessionKeyId ?? "";
  const turnKey = turnId ? `${sessionKeyId}|turn:${turnId}` : `${sessionKeyId}|pending`;
  const prefix = input.cardPrefix;
  const blocks: TranscriptBlockRow[] = [];

  if (hasUser) {
    blocks.push({
      kind: "user",
      key: `${turnKey}|u:0`,
      turnKey,
      turnId,
      partKey: `${prefix}pending-${turnId || userText || userImages.length}`,
      text: userText,
      ...(input.userPrompt.agentType ? { agentType: input.userPrompt.agentType } : {}),
      timestamp: createdAt,
      images: userImages,
      ...(referenceDraft ? { referenceDraft } : {}),
      showCopy: false,
      live: true,
      ...(input.accessibilityLabel ? { accessibilityLabel: input.accessibilityLabel } : {}),
      topGap: 0,
    });
  }

  const seenItemKeys = new Set<string>();
  let textOrdinal = 0;
  let thinkingOrdinal = 0;
  let itemCount = 0;

  if (hasDisplay) {
    const lastIdx = input.liveDisplayBlocks.length - 1;
    input.liveDisplayBlocks.forEach((block, index) => {
      const topGap = TRANSCRIPT_ROW_GAP + (index === 0 && hasUser ? space.xs : 0);
      itemCount += 1;
      if (block.kind === "liveText") {
        const key = `${turnKey}|text:${textOrdinal}`;
        textOrdinal += 1;
        blocks.push({
          kind: "text",
          key,
          turnKey,
          turnId,
          sessionKey: input.sessionKeyId,
          itemKey: `${prefix}${block.key}`,
          liveSlice: {
            pane: input.pane,
            roundId: block.roundId,
            start: block.start,
            ...(block.end !== undefined ? { end: block.end } : {}),
          },
          live: true,
          preserveFullReply: true,
          topGap,
        });
        return;
      }
      if (block.kind === "thinking") {
        const key = `${turnKey}|thinking:${thinkingOrdinal}`;
        thinkingOrdinal += 1;
        blocks.push({
          kind: "item",
          key,
          turnKey,
          turnId,
          sessionKey: input.sessionKeyId,
          item: block,
          preserveFullReply: true,
          live: true,
          cardPrefix: prefix,
          topGap,
        });
        return;
      }
      const rawKey = `${turnKey}|${block.key}`;
      const key = seenItemKeys.has(rawKey) ? `${rawKey}#${index}` : rawKey;
      seenItemKeys.add(key);
      const groupCardId = input.ephemeral && prefix ? `${prefix}${block.key}` : block.key;
      blocks.push({
        kind: "item",
        key,
        turnKey,
        turnId,
        sessionKey: input.sessionKeyId,
        item: block,
        preserveFullReply: true,
        live: true,
        ...(input.ephemeral && prefix ? { cardPrefix: prefix } : {}),
        awaitingNext: block.kind === "explore" && input.trailingGroupAwaitingNext && index === lastIdx,
        topGap,
      });
      if (block.kind === "explore" && isCardExpanded(groupCardId)) {
        block.items.forEach((entry, stepIndex) => {
          blocks.push({
            kind: "groupStep",
            key: `${key}|step:${entry.key || stepIndex}`,
            turnKey,
            turnId,
            sessionKey: input.sessionKeyId,
            groupCardId,
            entry,
            index: stepIndex,
            first: stepIndex === 0,
            live: true,
            ...(input.ephemeral && prefix ? { cardPrefix: prefix } : {}),
            topGap: stepIndex === 0 ? space.xs : 0,
          });
        });
      }
    });
  }

  for (let i = 0; i < steered.length; i += 1) {
    const msg = steered[i]!;
    blocks.push({
      kind: "user",
      key: `${turnKey}|steer:${msg.id}`,
      turnKey,
      turnId,
      partKey: `${prefix}steer-${msg.id}`,
      text: msg.text,
      timestamp: msg.createdAt,
      images: [],
      showCopy: false,
      live: true,
      topGap: TRANSCRIPT_ROW_GAP + space.xs,
    });
  }

  if (input.awaitingResponse) {
    blocks.push({
      kind: "footer",
      key: `${turnKey}|footer`,
      turnKey,
      turnId,
      live: true,
      liveMode: "waiting",
      waitingAccessibilityLabel: input.waitingAccessibilityLabel ?? `${prefix}turn-waiting-indicator`,
      waitingEnterDelay: itemCount === 0 ? 45 : 0,
      waitingStartedAt: input.waitingStartedAt,
      topGap: TRANSCRIPT_ROW_GAP + (itemCount === 0 && (hasUser || steered.length > 0) ? space.xs : 0),
    });
  } else if (input.reserveFooterSpace) {
    blocks.push({
      kind: "footer",
      key: `${turnKey}|footer`,
      turnKey,
      turnId,
      live: true,
      liveMode: "reserve",
      topGap: TRANSCRIPT_ROW_GAP,
    });
  }

  if (blocks.length > 0) {
    blocks[0]!.topGap = TRANSCRIPT_TURN_GAP;
  }

  const turnRow: TurnRow = {
    key: turnKey,
    sessionKey: input.sessionKeyId,
    turn: {
      turnId,
      user: userText ? { text: userText } : undefined,
      ...(createdAt ? { timestamp: createdAt } : {}),
      items: [],
    },
  };

  return { turnRow, blocks };
}

export function buildTranscriptBlockProjection(
  turnRows: ReadonlyArray<TurnRow>,
  isSecondary: boolean,
  liveStreamedTurnIds: ReadonlySet<string>,
  liveTurnInput?: LiveTurnProjectionInput | null,
): TranscriptBlockProjection {
  const rows: TranscriptBlockRow[] = [];
  let structuralRowCount = 0;
  let lastStructuralRowKey = "";
  const railTurnRows: TurnRow[] = [...turnRows];
  const firstIndexByTurnKey = new Map<string, number>();
  const firstIndexByTurnId = new Map<string, number>();
  let characters: ReturnType<typeof createSubagentCharacterIndex> | undefined;

  const appendTurnBlocks = (turnKey: string, turnBlocks: TranscriptBlockRow[]) => {
    if (turnBlocks.length === 0) return;
    const startIdx = rows.length;
    firstIndexByTurnKey.set(turnKey, startIdx);
    const tid = turnBlocks[0]!.turnId;
    if (tid && !firstIndexByTurnId.has(tid)) {
      firstIndexByTurnId.set(tid, startIdx);
    }
    for (let i = 0; i < turnBlocks.length; i += 1) {
      const row = turnBlocks[i]!;
      if (row.kind === "item" && row.item.kind === "subagents") {
        characters ??= createSubagentCharacterIndex();
        const item = characters(row.item, row.sessionKey);
        rows.push(item === row.item ? row : { ...row, item });
      } else {
        rows.push(row);
      }
      if (row.kind !== "groupStep") {
        structuralRowCount += 1;
        lastStructuralRowKey = row.key;
      }
    }
  };

  for (let t = 0; t < turnRows.length; t += 1) {
    const turnRow = turnRows[t]!;
    appendTurnBlocks(turnRow.key, blocksForSingleTurn(turnRow, isSecondary, liveStreamedTurnIds));
  }

  if (liveTurnInput) {
    const starting = liveTurnInput.steeringBubbles?.find(bubble => bubble.turnId === liveTurnInput.liveTurnId);
    const liveProjected = blocksForLiveTurn(starting ? { ...liveTurnInput, userPrompt: starting } : liveTurnInput);
    if (liveProjected) {
      if (!firstIndexByTurnKey.has(liveProjected.turnRow.key)) {
        railTurnRows.push(liveProjected.turnRow);
      }
      appendTurnBlocks(liveProjected.turnRow.key, liveProjected.blocks);
    }
    if (liveTurnInput.trailingPendingTurn) {
      const next = liveTurnInput.trailingPendingTurn;
      const pendingProjected = blocksForLiveTurn({
        pane: liveTurnInput.pane,
        sessionKeyId: liveTurnInput.sessionKeyId,
        liveTurnId: "",
        pendingTurnId: next.turnId,
        userPrompt: next.userPrompt,
        liveDisplayBlocks: [],
        awaitingResponse: next.awaitingResponse,
        trailingGroupAwaitingNext: false,
        waitingStartedAt: next.waitingStartedAt,
        reserveFooterSpace: false,
        cardPrefix: liveTurnInput.cardPrefix,
      });
      if (pendingProjected) {
        if (!firstIndexByTurnKey.has(pendingProjected.turnRow.key)) {
          railTurnRows.push(pendingProjected.turnRow);
        }
        appendTurnBlocks(pendingProjected.turnRow.key, pendingProjected.blocks);
      }
    }
    for (const bubble of liveTurnInput.steeringBubbles ?? []) {
      if (firstIndexByTurnId.has(bubble.turnId)) continue;
      const preview = blocksForLiveTurn({
        ...liveTurnInput,
        liveTurnId: bubble.turnId,
        userPrompt: bubble,
        liveDisplayBlocks: [],
        steeredMessages: [],
        awaitingResponse: false,
        reserveFooterSpace: false,
      });
      if (preview) {
        railTurnRows.push(preview.turnRow);
        appendTurnBlocks(preview.turnRow.key, preview.blocks);
      }
    }
  }

  return { rows, structuralRowCount, lastStructuralRowKey, railTurnRows, firstIndexByTurnKey, firstIndexByTurnId };
}

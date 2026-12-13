// Real-time session lifecycle and live streaming engine shared identically by
// Primary (Pane 0) and Secondary Split (Pane 1) panes via one `LivePaneSlot`
// abstraction.
//
// Core invariants:
// 1. Structural turn/round/tool state (`liveTurn`) NEVER mutates on steady-state
//    text/thinking chunks — each round owns decoupled reactive text/thinking
//    signals drained on a single vsync-aligned `requestAnimationFrame` loop.
// 2. Settlement is strictly turn-ID fenced: an earlier turn's `loadTurns` or
//    `session-history-changed` can NEVER wipe a newer submitting or running
//    turn's `pendingTurnState`, `liveTurn`, or `roundStreams`.
// 3. User input is preserved across every transition (optimistic send ->
//    `dialog-turn-started` -> out-of-order chunks -> session switch/park ->
//    running-turn journal hydration -> live steering -> atomic settlement).

import { dismissSteeringBubble, steeringBubblesFor } from "./steeringBubbles";
import {
  batch,
  computed,
  lifecycle,
  platform,
  signal,
  untracked,
  type Accessor,
  type Signal,
} from "nsh";
import { admitRuntimeEvent, runtimeEventCursor } from "./runtimeEventReplay";
import { isAcpAgentType } from "./shared/acpIdentity";
import { applyToolEvent, replayStepStartTime, type StepStartTime, type LiveRoundMeta, type LiveToolItem } from "./liveToolEvents";
export { liveToolToCallView, type LiveToolItem } from "./liveToolEvents";
import {
  ANSWER_PACER_PROFILE,
  THINKING_PACER_PROFILE,
  createStreamPacerState,
  measureVisualUnits,
  notePacerAppended,
  notePacerSyncedToTarget,
  resetStreamPacerState,
  stepStreamPacer,
  type StreamPacerState,
} from "./streamPacer";
import type { RunningTurnSnapshot, TranscriptTurnView } from "./api";
import type { ImageAttachment } from "./attachmentStore";
import { backendConnection, listenEvent, windowShellId } from "./bridge";
import { forgetComposerDraft } from "./composerDraftStore";
import type { ToolCallView } from "./format";
import { recordPlanBuildTurn } from "./planBuildStore";
import {
  applyReviewQueueSample,
  clearReviewQueue,
  clearReviewQueueOrigins,
  removeReviewWait,
  type ReviewQueueSample,
} from "./reviewQueueStore";
import {
  forgetQueueForSession,
  hasPendingSteeringForSession,
  loadQueueForSession,
  markQueuedTurnStarted,
  queueForSession,
} from "./queueStore";
import type { SessionReferenceDraft } from "./sessionReferences";
import {
  clearSessionFailed,
  forgetSessionStatus,
  markSessionFailed,
  markSessionSeenIfViewing,
} from "./sessionStatusStore";
import { clearPermissionsForSession } from "./permissionStore";
import { clearPromptSuggestion, setPromptSuggestion } from "./promptSuggestionStore";
import {
  forgetSubagentSession,
  invalidateSessionLineage,
  linkSubagentSession,
  recordSubagentTurnEnded,
  recordSubagentTurnStarted,
} from "./subagentLinkStore";
import { clearQuestionsForSession, dropQuestionByToolId } from "./userQuestionStore";
import {
  activeSessionDevice,
  activeSessionId,
  activeSessionKey,
  activeWorkspaceId,
  bindAcpTurnAgent,
  bindPendingTurnId,
  clearPendingTurn,
  deviceContext,
  deviceIdOfKey,
  getSecondaryPaneBridge,
  loadTurns,
  onRunningTurnSnapshot,
  onSecondaryRunningTurnSnapshot,
  onSecondarySessionSwitch,
  onSecondaryStreamCleared,
  onSessionSwitch,
  onSplitPaneTransfer,
  onSplitPaneTransferSettled,
  onStreamCleared,
  patchSessionTitle,
  pendingTurnState,
  refreshSessionsSilently,
  removeSessionFromEvent,
  runningTurnId,
  runningTurns,
  secondarySessionDevice,
  secondarySessionId,
  secondarySessionKey,
  secondaryWorkspaceId,
  sessionKey,
  sessionTurns,
  setPendingTurn,
  splitPaneOpen,
  turnError,
  upsertSessionFromEvent,
  type PendingTurnState,
} from "./state";

export interface LiveModelRound extends LiveRoundMeta {
  text: string;
  thinking: string;
}

export interface LiveSteeredMessage {
  id: string;
  text: string;
  createdAt?: number;
}

export interface LiveTurnState {
  sessionId: string;
  agentType?: string;
  /** The device the session runs on (`""` without the fleet layer). */
  deviceId?: string;
  turnId: string | null;
  userText: string;
  /** Mid-turn steered user messages injected into this running turn. */
  steeredMessages?: readonly LiveSteeredMessage[];
  rounds: LiveModelRound[];
  /** Already-projected review calls. Kept by reference across unrelated stream updates. */
  reviewTools?: readonly ToolCallView[];
  /** True between `dialog-turn-completed` and the durable disk-persistence fence. */
  settling: boolean;
}

interface RoundStreamChannel {
  /** Full received text from the host (ground truth, never drops characters). */
  target: string;
  /** UTF-16 offset currently revealed into `displayed`. */
  revealed: number;
  /** Plain mirror of `displayed()` for O(1) untracked reads. */
  displayedText: string;
  /** Visual-unit smooth pacing state. */
  pacer: StreamPacerState;
  /** UTF-16 offset of the latest tool boundary in this round. */
  tailOffset: number;
  /** Reactive displayed text signal bound by UI views. */
  displayed: Signal<string>;
  /** Coarse boolean guard so `<If>` mounts once instead of re-evaluating per frame. */
  hasAny: Signal<boolean>;
  /** Coarse boolean guard for whether non-whitespace text arrived after `tailOffset`. */
  hasTail: Signal<boolean>;
}

interface RoundStreamEntry {
  readonly roundId: string;
  readonly text: RoundStreamChannel;
  readonly thinking: RoundStreamChannel;
}

interface ParkedRound {
  meta: LiveRoundMeta;
  text: string;
  thinking: string;
}

interface ParkedTurn {
  sessionId: string;
  agentType?: string;
  turnId: string | null;
  userText: string;
  images?: ImageAttachment[];
  referenceDraft?: SessionReferenceDraft;
  steeredMessages?: LiveSteeredMessage[];
  rounds: ParkedRound[];
}

interface LivePaneSlot {
  readonly pane: 0 | 1;
  readonly liveTurn: Signal<LiveTurnState | null>;
  readonly hasText: Signal<boolean>;
  readonly hasThinking: Signal<boolean>;
  roundStreams: Map<string, RoundStreamEntry>;
  isActive(sessionId: string, origin: string): boolean;
  stillViewing(sessionId: string, origin: string): boolean;
  getSessionId(): string | null;
  getDeviceId(): string;
  getWorkspaceId(): string | null;
  getTurns(): TranscriptTurnView[];
  getPendingTurn(): PendingTurnState | null;
  setPendingTurn(
    sessionId: string,
    userText: string,
    turnId?: string,
    images?: ImageAttachment[],
    referenceDraft?: SessionReferenceDraft,
    agentType?: string,
  ): void;
  bindPendingTurnId(
    sessionId: string,
    turnId: string,
    userText?: string,
    images?: ImageAttachment[],
  ): void;
  clearPendingTurn(sessionId?: string, key?: string, expectedTurnId?: string): void;
  loadTurns(
    sessionId: string,
    options?: { silent?: boolean; onCommit?: (loaded: TranscriptTurnView[]) => void },
  ): Promise<TranscriptTurnView[] | null>;
  setTurnError(message: string): void;
  setRunningTurnId?(turnId: string | null): void;
  getRunningTurnId(key: string): string | null;
}

const FRAME_BUDGET_MS = 16.67;
const MAX_FRAME_DT_MS = 28;
const DRAIN_SAFETY_FALLBACK_MS = 48;
const IMMEDIATE_STEP_MIN_GAP_MS = 14;
const SMOOTH_FINISH_MAX_BACKLOG = 360;

/**
 * Whether `text` holds anything other than whitespace from `from` on, without
 * allocating a trimmed copy on every streaming frame.
 */
export function hasVisibleTextFrom(text: string, from = 0): boolean {
  for (let i = Math.max(0, from); i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (
      c > 0x20 &&
      c !== 0xa0 &&
      c !== 0xfeff &&
      c !== 0x1680 &&
      !(c >= 0x2000 && c <= 0x200a) &&
      c !== 0x2028 &&
      c !== 0x2029 &&
      c !== 0x202f &&
      c !== 0x205f &&
      c !== 0x3000
    ) {
      return true;
    }
    if (c <= 0x20 && c !== 0x20 && (c < 0x09 || c > 0x0d)) return true;
  }
  return false;
}

function createSlot(config: Omit<LivePaneSlot, "liveTurn" | "hasText" | "hasThinking" | "roundStreams">): LivePaneSlot {
  return {
    ...config,
    liveTurn: signal<LiveTurnState | null>(null),
    hasText: signal<boolean>(false),
    hasThinking: signal<boolean>(false),
    roundStreams: new Map<string, RoundStreamEntry>(),
  };
}

const primarySlot = createSlot({
  pane: 0,
  isActive: (sessionId, origin) =>
    Boolean(sessionId) && sessionId === activeSessionId() && origin === activeSessionDevice(),
  stillViewing: (sessionId, origin) =>
    activeSessionId() === sessionId && activeSessionDevice() === origin,
  getSessionId: () => activeSessionId(),
  getDeviceId: () => activeSessionDevice(),
  getWorkspaceId: () => activeWorkspaceId(),
  getTurns: () => untracked(sessionTurns),
  getPendingTurn: () => untracked(pendingTurnState),
  setPendingTurn: (...args) => setPendingTurn(...args),
  bindPendingTurnId: (sessionId, turnId, userText, images) =>
    bindPendingTurnId(sessionId, turnId, userText, images),
  clearPendingTurn: (sessionId, key, expectedTurnId) =>
    clearPendingTurn(sessionId, key, expectedTurnId),
  loadTurns: (sessionId, options) => loadTurns(sessionId, options),
  setTurnError: message => turnError.set(message),
  setRunningTurnId: turnId => runningTurnId.set(turnId),
  getRunningTurnId: key => runningTurnId() ?? runningTurns()[key] ?? null,
});

const secondarySlot = createSlot({
  pane: 1,
  isActive: (sessionId, origin) =>
    splitPaneOpen() &&
    Boolean(sessionId) &&
    sessionId === secondarySessionId() &&
    origin === secondarySessionDevice(),
  stillViewing: (sessionId, origin) =>
    splitPaneOpen() && secondarySessionId() === sessionId && secondarySessionDevice() === origin,
  getSessionId: () => secondarySessionId(),
  getDeviceId: () => secondarySessionDevice(),
  getWorkspaceId: () => secondaryWorkspaceId(),
  getTurns: () => getSecondaryPaneBridge()?.getTurns() ?? [],
  getPendingTurn: () => getSecondaryPaneBridge()?.getPendingTurn() ?? null,
  setPendingTurn: (...args) => getSecondaryPaneBridge()?.setPendingTurn(...args),
  bindPendingTurnId: (sessionId, turnId, userText, images) =>
    getSecondaryPaneBridge()?.bindPendingTurnId(sessionId, turnId, userText, images),
  clearPendingTurn: (sessionId, key, expectedTurnId) =>
    getSecondaryPaneBridge()?.clearPendingTurn(sessionId, key, expectedTurnId),
  loadTurns: (sessionId, options) =>
    getSecondaryPaneBridge()?.loadTurns(sessionId, options) ?? Promise.resolve(null),
  setTurnError: message => getSecondaryPaneBridge()?.setTurnError(message),
  getRunningTurnId: key => runningTurns()[key] ?? null,
});

const ALL_SLOTS: readonly LivePaneSlot[] = [primarySlot, secondarySlot];

/** Structured live rounds & tools for the active session's in-flight/settling turn. */
export const liveTurn = primarySlot.liveTurn;
/** Structured live rounds & tools for the secondary split pane's in-flight/settling turn. */
export const secondaryLiveTurn = secondarySlot.liveTurn;
/** True while any buffered live text or thinking is still smoothly draining. */
export const isStreamDraining = signal<boolean>(false);

/**
 * Local estimate of the streaming round's output rate (tokens/second) for each
 * pane, or `null` while it is not measurable yet (below the minimum window).
 * The wire carries no token count mid-stream, so this is estimated from local
 * text arrival; the settled footer metrics use host-reported tokens instead.
 */
export const liveStreamRate = signal<number | null>(null);
export const secondaryStreamRate = signal<number | null>(null);

export const hasLiveText = computed<boolean>(() => primarySlot.hasText());
export const hasLiveThinking = computed<boolean>(() => primarySlot.hasThinking());
export const hasLiveTools = computed<boolean>(() => {
  const live = primarySlot.liveTurn();
  return Boolean(live?.rounds.some(round => round.tools.length > 0));
});
export const hasLiveContent = computed<boolean>(
  () => hasLiveText() || hasLiveThinking() || hasLiveTools(),
);
export const liveTools = computed<LiveToolItem[]>(() => {
  const live = primarySlot.liveTurn();
  return live ? live.rounds.flatMap(round => round.tools) : [];
});

// Only channels with undisplayed text need a frame, even if a turn has hundreds of completed rounds.
const pendingChannels = new Map<RoundStreamChannel, { slot: LivePaneSlot; thinking: boolean }>();
let eventOrigin = "";
let drainRafId: number | null = null;
let drainFallbackTimerId: ReturnType<typeof setTimeout> | null = null;
let lastDrainFrameMs: number | null = null;
let lastDrainCommitMs = 0;
let smoothingOverride: boolean | null = null;

function keyOf(sessionId: string, origin: string = eventOrigin): string {
  return `${origin}/${sessionId}`;
}

function nowTimestampMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function isHeadlessTestHost(): boolean {
  return (
    platform.os !== "web" &&
    windowShellId() === "host-page" &&
    backendConnection().kind === "dev"
  );
}

function shouldCoalesceToFrame(): boolean {
  if (typeof requestAnimationFrame !== "function") return false;
  if (smoothingOverride !== null) return smoothingOverride;
  return !isHeadlessTestHost();
}

function shouldSmoothStream(): boolean {
  if (!shouldCoalesceToFrame()) return false;
  if (smoothingOverride === true) return true;
  return lifecycle() !== "background";
}

export function setStreamingSmoothingEnabled(enabled: boolean | null): void {
  smoothingOverride = enabled;
}

function createChannel(): RoundStreamChannel {
  return {
    target: "",
    revealed: 0,
    displayedText: "",
    pacer: createStreamPacerState(),
    tailOffset: 0,
    displayed: signal<string>(""),
    hasAny: signal<boolean>(false),
    hasTail: signal<boolean>(false),
  };
}

function syncChannelFlags(channel: RoundStreamChannel, appendedFrom = 0): void {
  const text = channel.displayedText;
  const nonEmpty = (appendedFrom > 0 && channel.hasAny()) || hasVisibleTextFrom(text, appendedFrom);
  if (channel.hasAny() !== nonEmpty) channel.hasAny.set(nonEmpty);
  const tailNonEmpty = (appendedFrom > 0 && channel.hasTail()) || hasVisibleTextFrom(text, Math.max(appendedFrom, channel.tailOffset));
  if (channel.hasTail() !== tailNonEmpty) channel.hasTail.set(tailNonEmpty);
}

function setChannelTailOffset(channel: RoundStreamChannel, offset: number): void {
  const clamped = Math.max(0, offset);
  if (channel.tailOffset === clamped) return;
  channel.tailOffset = clamped;
  syncChannelFlags(channel);
}

function maxToolTextOffset(tools: readonly LiveToolItem[]): number {
  let max = 0;
  for (const tool of tools) {
    if (typeof tool.textOffset === "number" && tool.textOffset > max) max = tool.textOffset;
  }
  return max;
}

function ensureSlotRoundStream(slot: LivePaneSlot, roundId: string): RoundStreamEntry {
  let entry = slot.roundStreams.get(roundId);
  if (!entry) {
    entry = { roundId, text: createChannel(), thinking: createChannel() };
    slot.roundStreams.set(roundId, entry);
  }
  return entry;
}

function appendToChannel(channel: RoundStreamChannel, chunk: string): void {
  channel.target += chunk;
  channel.pacer.finishing = false;
  notePacerAppended(channel.pacer, chunk);
}

function resetChannel(channel: RoundStreamChannel): void {
  pendingChannels.delete(channel);
  channel.target = "";
  channel.revealed = 0;
  resetStreamPacerState(channel.pacer);
  channel.tailOffset = 0;
  if (channel.displayedText !== "") {
    channel.displayedText = "";
    channel.displayed.set("");
  }
  syncChannelFlags(channel);
}

function commitChannelImmediate(channel: RoundStreamChannel, restored?: string): boolean {
  pendingChannels.delete(channel);
  if (restored !== undefined) {
    channel.target = restored;
    channel.pacer.targetUnits = measureVisualUnits(restored);
  }
  const target = channel.target;
  notePacerSyncedToTarget(channel.pacer);
  if (channel.revealed === target.length && channel.displayedText === target) return false;
  const appendedFrom = restored === undefined ? channel.revealed : 0;
  channel.revealed = target.length;
  channel.displayedText = target;
  channel.displayed.set(target);
  syncChannelFlags(channel, appendedFrom);
  return true;
}

function advanceChannel(
  channel: RoundStreamChannel,
  nowMs: number,
  dtMs: number,
  smooth: boolean,
  isThinking: boolean,
): boolean {
  const target = channel.target;
  const targetLen = target.length;
  if (channel.revealed >= targetLen) {
    stepStreamPacer(
      channel.pacer,
      target,
      channel.revealed,
      nowMs,
      dtMs,
      isThinking ? THINKING_PACER_PROFILE : ANSWER_PACER_PROFILE,
    );
    if (channel.displayedText !== target) {
      channel.revealed = targetLen;
      channel.displayedText = target;
      channel.displayed.set(target);
      syncChannelFlags(channel);
      return true;
    }
    return false;
  }

  if (!smooth) return commitChannelImmediate(channel);

  const outcome = stepStreamPacer(
    channel.pacer,
    target,
    channel.revealed,
    nowMs,
    dtMs,
    isThinking ? THINKING_PACER_PROFILE : ANSWER_PACER_PROFILE,
  );
  if (!outcome.advanced) return false;

  const appendedFrom = channel.revealed;
  channel.revealed = outcome.nextRevealed;
  const nextText = outcome.nextRevealed >= targetLen ? target : target.slice(0, outcome.nextRevealed);
  channel.displayedText = nextText;
  channel.displayed.set(nextText);
  syncChannelFlags(channel, appendedFrom);
  return true;
}

function markSlotContent(slot: LivePaneSlot, thinking: boolean): void {
  const flag = thinking ? slot.hasThinking : slot.hasText;
  if (!flag()) flag.set(true);
}

function syncSlotContentFlags(slot: LivePaneSlot): void {
  let anyText = false;
  let anyThinking = false;
  for (const entry of slot.roundStreams.values()) {
    if (!anyText && entry.text.displayedText.length > 0) anyText = true;
    if (!anyThinking && entry.thinking.displayedText.length > 0) anyThinking = true;
    if (anyText && anyThinking) break;
  }
  if (slot.hasText() !== anyText) slot.hasText.set(anyText);
  if (slot.hasThinking() !== anyThinking) slot.hasThinking.set(anyThinking);
}

function clearDrainSchedule(): void {
  if (drainRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(drainRafId);
  }
  drainRafId = null;
  if (drainFallbackTimerId !== null) clearTimeout(drainFallbackTimerId);
  drainFallbackTimerId = null;
}

function stopDrainIfIdle(): void {
  if (pendingChannels.size === 0) {
    clearDrainSchedule();
    lastDrainFrameMs = null;
    if (isStreamDraining()) isStreamDraining.set(false);
  }
}

function drainFrame(frameTimestamp: number, forceAll = false): void {
  clearDrainSchedule();

  const nowMs = Number.isFinite(frameTimestamp) && frameTimestamp > 0 ? frameTimestamp : nowTimestampMs();
  const smooth = !forceAll && shouldSmoothStream();
  const prevMs = lastDrainFrameMs;
  lastDrainFrameMs = nowMs;
  const dtMs =
    prevMs === null
      ? FRAME_BUDGET_MS
      : Math.min(MAX_FRAME_DT_MS, Math.max(4, nowMs - prevMs));

  batch(() => {
    for (const [channel, { slot, thinking }] of pendingChannels) {
      if (advanceChannel(channel, nowMs, dtMs, smooth, thinking)) {
        lastDrainCommitMs = nowMs;
        markSlotContent(slot, thinking);
      }
      if (channel.revealed >= channel.target.length) pendingChannels.delete(channel);
    }
    if (isStreamDraining() !== (pendingChannels.size > 0)) isStreamDraining.set(pendingChannels.size > 0);
  });

  if (pendingChannels.size > 0) {
    scheduleDrainFrame();
  } else {
    lastDrainFrameMs = null;
  }
}

function scheduleDrainFrame(): void {
  if (drainRafId !== null || drainFallbackTimerId !== null) return;
  if (!isStreamDraining()) isStreamDraining.set(true);
  if (typeof requestAnimationFrame === "function") {
    drainRafId = requestAnimationFrame(ts => {
      drainRafId = null;
      drainFrame(ts, false);
    });
  }
  // Safety fallback if the window throttles rAF while occluded or unfocused.
  drainFallbackTimerId = setTimeout(() => {
    drainFallbackTimerId = null;
    drainFrame(nowTimestampMs(), false);
  }, DRAIN_SAFETY_FALLBACK_MS);
}

function flushSlotStreams(slot: LivePaneSlot): void {
  if (slot.roundStreams.size === 0) return;
  let changed = false;
  batch(() => {
    for (const entry of slot.roundStreams.values()) {
      if (commitChannelImmediate(entry.thinking)) changed = true;
      if (commitChannelImmediate(entry.text)) changed = true;
    }
    if (changed) {
      syncSlotContentFlags(slot);
    }
    stopDrainIfIdle();
  });
}

function finishSlotStreamsSmoothlyOrFlush(slot: LivePaneSlot): void {
  if (!shouldSmoothStream()) {
    flushSlotStreams(slot);
    return;
  }
  let totalBacklog = 0;
  for (const entry of slot.roundStreams.values()) {
    totalBacklog += Math.max(0, entry.text.target.length - entry.text.revealed);
    totalBacklog += Math.max(0, entry.thinking.target.length - entry.thinking.revealed);
  }
  if (totalBacklog === 0) return;
  if (totalBacklog > SMOOTH_FINISH_MAX_BACKLOG) {
    flushSlotStreams(slot);
    return;
  }
  for (const entry of slot.roundStreams.values()) {
    if (entry.text.revealed < entry.text.target.length) entry.text.pacer.finishing = true;
    if (entry.thinking.revealed < entry.thinking.target.length) entry.thinking.pacer.finishing = true;
  }
  scheduleDrainFrame();
}

function clearSlotStreams(slot: LivePaneSlot): void {
  for (const entry of slot.roundStreams.values()) {
    resetChannel(entry.text);
    resetChannel(entry.thinking);
  }
  slot.roundStreams.clear();
  clearSlotStreamRate(slot);
  if (slot.hasText()) slot.hasText.set(false);
  if (slot.hasThinking()) slot.hasThinking.set(false);
  stopDrainIfIdle();
}

/** Immediately drains all pending streaming text across all panes with zero loss. */
export function flushStreamingBuffers(): void {
  clearDrainSchedule();
  lastDrainFrameMs = null;
  batch(() => {
    for (const slot of ALL_SLOTS) flushSlotStreams(slot);
    if (isStreamDraining()) isStreamDraining.set(false);
  });
}

// ── Fine-grained per-round reactive readers ──────────────────────────────────

export function roundTextSignal(roundId: string): Accessor<string> {
  return ensureSlotRoundStream(primarySlot, roundId).text.displayed;
}
export function roundThinkingSignal(roundId: string): Accessor<string> {
  return ensureSlotRoundStream(primarySlot, roundId).thinking.displayed;
}
export function getLiveRoundText(roundId: string): string {
  return primarySlot.roundStreams.get(roundId)?.text.displayed() ?? "";
}
export function getLiveRoundThinking(roundId: string): string {
  return primarySlot.roundStreams.get(roundId)?.thinking.displayed() ?? "";
}
export function hasLiveRoundText(roundId: string): boolean {
  return primarySlot.roundStreams.get(roundId)?.text.hasAny() ?? false;
}
export function hasLiveRoundTailText(roundId: string): boolean {
  return primarySlot.roundStreams.get(roundId)?.text.hasTail() ?? false;
}
export function hasLiveRoundThinking(roundId: string): boolean {
  return primarySlot.roundStreams.get(roundId)?.thinking.hasAny() ?? false;
}
export function getSecondaryLiveRoundText(roundId: string): string {
  return secondarySlot.roundStreams.get(roundId)?.text.displayed() ?? "";
}
export function getSecondaryLiveRoundThinking(roundId: string): string {
  return secondarySlot.roundStreams.get(roundId)?.thinking.displayed() ?? "";
}
export function hasSecondaryLiveRoundText(roundId: string): boolean {
  return secondarySlot.roundStreams.get(roundId)?.text.hasAny() ?? false;
}
export function hasSecondaryLiveRoundTailText(roundId: string): boolean {
  return secondarySlot.roundStreams.get(roundId)?.text.hasTail() ?? false;
}
export function hasSecondaryLiveRoundThinking(roundId: string): boolean {
  return secondarySlot.roundStreams.get(roundId)?.thinking.hasAny() ?? false;
}

// ── Round / Turn object construction ─────────────────────────────────────────

function makeLiveRound(meta: LiveRoundMeta, entry: RoundStreamEntry): LiveModelRound {
  const round: Record<string, unknown> = {
    roundId: meta.roundId,
    roundIndex: meta.roundIndex,
    tools: meta.tools,
    completed: meta.completed,
  };
  if (meta.reviewTools) round.reviewTools = meta.reviewTools;
  if (meta.attemptId !== undefined) round.attemptId = meta.attemptId;
  if (meta.effectiveModelName !== undefined) round.effectiveModelName = meta.effectiveModelName;
  if (meta.reasoningKind !== undefined) round.reasoningKind = meta.reasoningKind;
  if (meta.thinkingStartedAt !== undefined) round.thinkingStartedAt = meta.thinkingStartedAt;
  if (meta.thinkingEnded !== undefined) round.thinkingEnded = meta.thinkingEnded;
  if (meta.durationMs !== undefined) round.durationMs = meta.durationMs;

  Object.defineProperties(round, {
    text: {
      enumerable: true,
      configurable: true,
      get(): string {
        return entry.text.displayed();
      },
    },
    thinking: {
      enumerable: true,
      configurable: true,
      get(): string {
        return entry.thinking.displayed();
      },
    },
  });
  return round as unknown as LiveModelRound;
}

function extractRoundMeta(round: LiveModelRound): LiveRoundMeta {
  return {
    roundId: round.roundId,
    roundIndex: round.roundIndex,
    ...(round.attemptId !== undefined ? { attemptId: round.attemptId } : {}),
    ...(round.effectiveModelName !== undefined ? { effectiveModelName: round.effectiveModelName } : {}),
    ...(round.reasoningKind !== undefined ? { reasoningKind: round.reasoningKind } : {}),
    thinkingStartedAt: round.thinkingStartedAt,
    ...(round.thinkingEnded !== undefined ? { thinkingEnded: round.thinkingEnded } : {}),
    tools: round.tools,
    reviewTools: round.reviewTools,
    completed: round.completed,
    ...(round.durationMs !== undefined ? { durationMs: round.durationMs } : {}),
  };
}

function reviewToolsInRounds(rounds: readonly LiveModelRound[]): readonly ToolCallView[] | undefined {
  const calls = rounds.flatMap(round => (round.reviewTools ? [...round.reviewTools.values()] : []));
  return calls.length ? calls : undefined;
}

function withLiveRound(state: LiveTurnState, index: number, round: LiveModelRound): LiveTurnState {
  const rounds = [...state.rounds];
  rounds[index < 0 ? rounds.length : index] = round;
  const reviewTools =
    state.rounds[index]?.reviewTools === round.reviewTools
      ? state.reviewTools
      : reviewToolsInRounds(rounds);
  return { ...state, rounds, reviewTools };
}

function persistedUserTextForTurn(slot: LivePaneSlot, turnId: string | null): string {
  if (!turnId) return "";
  const match = slot.getTurns().find(turn => turn.turnId === turnId);
  return match?.user?.text?.trim() ?? "";
}

function resolveUserTextForSlot(
  slot: LivePaneSlot,
  sessionId: string,
  turnId: string | null,
  explicit?: string,
): string {
  const incoming = explicit?.trim() ?? "";
  if (incoming) return incoming;
  const current = slot.liveTurn();
  if (
    current &&
    current.sessionId === sessionId &&
    (!turnId || !current.turnId || current.turnId === turnId) &&
    current.userText.trim()
  ) {
    return current.userText;
  }
  const pending = slot.getPendingTurn();
  if (
    pending &&
    pending.sessionId === sessionId &&
    (!turnId || !pending.turnId || pending.turnId === turnId) &&
    pending.userText.trim()
  ) {
    return pending.userText;
  }
  return persistedUserTextForTurn(slot, turnId);
}

function ensureSlotTurn(slot: LivePaneSlot, sessionId: string, turnId: string | null): LiveTurnState {
  const current = slot.liveTurn();
  if (
    current &&
    current.sessionId === sessionId &&
    (current.deviceId ?? "") === eventOrigin &&
    (!turnId || !current.turnId || current.turnId === turnId)
  ) {
    const resolvedUser = current.userText || resolveUserTextForSlot(slot, sessionId, turnId ?? current.turnId);
    if ((turnId && !current.turnId) || (resolvedUser && resolvedUser !== current.userText)) {
      return { ...current, turnId: turnId ?? current.turnId, userText: resolvedUser };
    }
    return current;
  }
  if (slot.roundStreams.size > 0) clearSlotStreams(slot);
  return {
    sessionId,
    deviceId: eventOrigin,
    turnId,
    userText: resolveUserTextForSlot(slot, sessionId, turnId),
    rounds: [],
    settling: false,
  };
}

function upsertSlotRoundMeta(
  slot: LivePaneSlot,
  state: LiveTurnState,
  roundId: string,
  updater: (meta: LiveRoundMeta) => LiveRoundMeta,
  defaults?: { roundIndex?: number; effectiveModelName?: string; attemptId?: string },
): LiveTurnState {
  const entry = ensureSlotRoundStream(slot, roundId);
  const index = state.rounds.findIndex(item => item.roundId === roundId);
  if (index >= 0) {
    const prevMeta = extractRoundMeta(state.rounds[index]!);
    const updatedMeta = updater(prevMeta);
    if (updatedMeta === prevMeta) return state;
    return withLiveRound(state, index, makeLiveRound(updatedMeta, entry));
  }
  const createdMeta = updater({
    roundId,
    roundIndex: defaults?.roundIndex ?? state.rounds.length,
    ...(defaults?.attemptId ? { attemptId: defaults.attemptId } : {}),
    ...(defaults?.effectiveModelName ? { effectiveModelName: defaults.effectiveModelName } : {}),
    tools: [],
    completed: false,
  });
  return withLiveRound(state, index, makeLiveRound(createdMeta, entry));
}

// ── Event payload shapes & extractors ────────────────────────────────────────

interface TextChunkPayload {
  sessionId?: string;
  session_id?: string;
  turnId?: string;
  turn_id?: string;
  roundId?: string;
  round_id?: string;
  attemptId?: string;
  attempt_id?: string;
  text?: string;
  delta?: string;
  content?: string;
  chunk?: string;
  contentType?: string;
  reasoningKind?: "reasoning" | "summary";
  isThinkingEnd?: boolean;
}

interface TurnEventPayload {
  sessionId?: string;
  session_id?: string;
  agentType?: string;
  userMessageMetadata?: { acpRuntimeOwnsHistory?: boolean; acpClientId?: string };
  turnId?: string;
  turn_id?: string;
  userInput?: string;
  user_input?: string;
  originalUserInput?: string;
  reason?: string;
  message?: string;
  error?: string;
  success?: boolean;
}

interface SteeringEventPayload {
  sessionId?: string;
  session_id?: string;
  turnId?: string;
  turn_id?: string;
  steeringId?: string;
  steering_id?: string;
  content?: string;
  displayContent?: string;
  display_content?: string;
}

interface ModelRoundEventPayload {
  sessionId?: string;
  session_id?: string;
  turnId?: string;
  turn_id?: string;
  roundId?: string;
  round_id?: string;
  roundIndex?: number;
  effectiveModelName?: string;
  durationMs?: number;
  diagnostic?: { attemptId?: string; attempt_id?: string };
}

interface ToolEventEnvelope {
  sessionId?: string;
  session_id?: string;
  turnId?: string;
  turn_id?: string;
  roundId?: string;
  round_id?: string;
  attemptId?: string;
  attempt_id?: string;
  toolEvent?: Record<string, unknown>;
  tool_event?: Record<string, unknown>;
}

interface SessionHistoryChangedPayload {
  sessionId?: string;
  session_id?: string;
  settledTurnId?: string;
  settled_turn_id?: string;
}

interface SessionTitleGeneratedPayload {
  sessionId?: string;
  session_id?: string;
  title?: string;
}

interface SessionCreatedPayload {
  sessionId?: string;
  session_id?: string;
  sessionName?: string;
  session_name?: string;
  agentType?: string;
  agent_type?: string;
  workspaceId?: string;
  workspace_id?: string;
}

function sessionOf(payload: { sessionId?: string; session_id?: string } | null | undefined): string {
  const id = payload?.sessionId ?? payload?.session_id;
  return typeof id === "string" ? id : "";
}

function turnOf(payload: { turnId?: string; turn_id?: string } | null | undefined): string | null {
  const id = payload?.turnId ?? payload?.turn_id;
  return typeof id === "string" && id ? id : null;
}

function roundOf(payload: { roundId?: string; round_id?: string } | null | undefined): string {
  const id = payload?.roundId ?? payload?.round_id;
  return typeof id === "string" && id ? id : "__default__";
}

function attemptOf(payload: { attemptId?: string; attempt_id?: string } | null | undefined): string | undefined {
  const id = payload?.attemptId ?? payload?.attempt_id;
  return typeof id === "string" && id ? id : undefined;
}

function slotForSession(sessionId: string, origin: string = eventOrigin): LivePaneSlot | null {
  if (secondarySlot.isActive(sessionId, origin)) return secondarySlot;
  if (primarySlot.isActive(sessionId, origin)) return primarySlot;
  return null;
}

// ── Cross-session parked turns, turn timing & replay state ───────────────────

const MAX_PARKED_TURNS = 16;
const MAX_PARKED_TEXT_CHARS = 512_000;
const MAX_SUPERSEDED_ATTEMPTS = 256;
const MAX_REPLAY_FLOORS = 64;

const supersededAttempts = new Set<string>();
const settlingTurns = new Map<string, { turnId: string | null; afterPersist: boolean }>();
const parkedTurns = new Map<string, ParkedTurn>();
const turnStarts = new Map<string, number>();

function appendBoundedParked(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length > MAX_PARKED_TEXT_CHARS
    ? combined.slice(combined.length - MAX_PARKED_TEXT_CHARS)
    : combined;
}

function recordSupersededAttempt(attemptId: string): void {
  supersededAttempts.add(attemptId);
  while (supersededAttempts.size > MAX_SUPERSEDED_ATTEMPTS) {
    const oldest = supersededAttempts.values().next().value;
    if (oldest === undefined) break;
    supersededAttempts.delete(oldest);
  }
}

function setReplayFloor(key: string, floor: { streamId: string; cursor: number }): void {
  if (replayFloors.has(key)) replayFloors.delete(key);
  replayFloors.set(key, floor);
  while (replayFloors.size > MAX_REPLAY_FLOORS) {
    const oldest = replayFloors.keys().next().value;
    if (oldest === undefined) break;
    replayFloors.delete(oldest);
  }
}

export function turnStartedAt(sessionId: string): number | undefined {
  return turnStarts.get(sessionKey(sessionId));
}

export function resetParkedTurns(): void {
  parkedTurns.clear();
}

export function resetLiveTurn(sessionKeyToClear?: string): void {
  batch(() => {
    clearSlotStreams(primarySlot);
    primarySlot.liveTurn.set(null);
  });
  if (sessionKeyToClear) {
    settlingTurns.delete(sessionKeyToClear);
  } else {
    supersededAttempts.clear();
    settlingTurns.clear();
  }
}

export function resetSecondaryLiveTurn(sessionKeyToClear?: string): void {
  batch(() => {
    clearSlotStreams(secondarySlot);
    secondarySlot.liveTurn.set(null);
  });
  if (sessionKeyToClear) {
    settlingTurns.delete(sessionKeyToClear);
  }
}

function parkedTurnFor(sessionId: string, turnId: string | null): ParkedTurn {
  const key = keyOf(sessionId);
  const existing = parkedTurns.get(key);
  if (existing && (!turnId || !existing.turnId || existing.turnId === turnId)) {
    if (turnId && !existing.turnId) existing.turnId = turnId;
    // Refresh LRU order.
    parkedTurns.delete(key);
    parkedTurns.set(key, existing);
    return existing;
  }
  const created: ParkedTurn = { sessionId, turnId, userText: "", rounds: [] };
  if (parkedTurns.has(key)) parkedTurns.delete(key);
  parkedTurns.set(key, created);
  while (parkedTurns.size > MAX_PARKED_TURNS) {
    const oldest = parkedTurns.keys().next().value;
    if (oldest === undefined) break;
    parkedTurns.delete(oldest);
  }
  return created;
}

function parkedRoundFor(
  turn: ParkedTurn,
  roundId: string,
  defaults?: { roundIndex?: number; effectiveModelName?: string; attemptId?: string },
): ParkedRound {
  let round = turn.rounds.find(item => item.meta.roundId === roundId);
  if (!round) {
    round = {
      meta: {
        roundId,
        roundIndex: defaults?.roundIndex ?? turn.rounds.length,
        ...(defaults?.attemptId ? { attemptId: defaults.attemptId } : {}),
        ...(defaults?.effectiveModelName ? { effectiveModelName: defaults.effectiveModelName } : {}),
        tools: [],
        completed: false,
      },
      text: "",
      thinking: "",
    };
    turn.rounds.push(round);
  }
  return round;
}

/** Snapshots the slot's running OR submitting turn before another session replaces it. */
function parkSlotTurn(slot: LivePaneSlot, sessionId: string | null, key: string | null, clearAfter: boolean): void {
  if (!sessionId || !key) return;
  const live = slot.liveTurn();
  const pending = slot.getPendingTurn();
  const pendingMatches = Boolean(
    pending && pending.sessionId === sessionId && (!pending.sessionKey || pending.sessionKey === key),
  );
  const liveMatches = Boolean(
    live && live.sessionId === sessionId && keyOf(sessionId, live.deviceId ?? "") === key && !live.settling,
  );
  const isRunning = Boolean(runningTurns()[key] || (slot.pane === 0 && runningTurnId()));

  if ((liveMatches && isRunning) || pendingMatches) {
    flushSlotStreams(slot);
    parkedTurns.set(key, {
      sessionId,
      agentType: (liveMatches ? live?.agentType : undefined) ?? (pendingMatches ? pending?.agentType : undefined),
      turnId: (liveMatches ? live!.turnId : null) ?? (pendingMatches ? pending!.turnId ?? null : null),
      userText: (liveMatches ? live!.userText : "") || (pendingMatches ? pending!.userText : ""),
      ...(pendingMatches && pending!.images?.length ? { images: [...pending!.images] } : {}),
      ...(pendingMatches && pending!.referenceDraft ? { referenceDraft: pending!.referenceDraft } : {}),
      ...(liveMatches && live!.steeredMessages?.length ? { steeredMessages: [...live!.steeredMessages] } : {}),
      rounds: liveMatches
        ? live!.rounds.map(round => {
            const entry = slot.roundStreams.get(round.roundId);
            return {
              meta: extractRoundMeta(round),
              text: entry?.text.target ?? "",
              thinking: entry?.thinking.target ?? "",
            };
          })
        : [],
    });
  }

  if (clearAfter) {
    batch(() => {
      clearSlotStreams(slot);
      slot.liveTurn.set(null);
    });
  }
}

/** Restores a parked running or submitting turn back onto a slot when its session opens again. */
function restoreSlotTurn(slot: LivePaneSlot, sessionId: string | null, key: string | null): void {
  if (!sessionId || !key) return;
  const parked = parkedTurns.get(key);
  if (!parked) return;
  parkedTurns.delete(key);
  const hasRunning = Boolean(runningTurns()[key]);
  const hasUser = Boolean(parked.userText || parked.images?.length || parked.referenceDraft);
  if (!hasRunning && !hasUser) return;

  batch(() => {
    clearSlotStreams(slot);
    if (hasRunning || parked.rounds.length > 0) {
      const rounds: LiveModelRound[] = [];
      for (const round of parked.rounds) {
        const entry = ensureSlotRoundStream(slot, round.meta.roundId);
        setChannelTailOffset(entry.text, maxToolTextOffset(round.meta.tools));
        commitChannelImmediate(entry.text, round.text);
        commitChannelImmediate(entry.thinking, round.thinking);
        rounds.push(makeLiveRound(round.meta, entry));
      }
      slot.liveTurn.set({
        sessionId,
        deviceId: deviceIdOfKey(key),
        agentType: parked.agentType,
        turnId: parked.turnId,
        userText: parked.userText,
        ...(parked.steeredMessages?.length ? { steeredMessages: parked.steeredMessages } : {}),
        rounds,
        reviewTools: reviewToolsInRounds(rounds),
        settling: false,
      });
      syncSlotContentFlags(slot);
    }
    if (hasUser) {
      slot.setPendingTurn(
        sessionId,
        parked.userText,
        parked.turnId ?? undefined,
        parked.images,
        parked.referenceDraft,
        parked.agentType,
      );
    }
  });
}

/** Swaps Pane 0 and Pane 1 live streaming slots in place with zero buffer loss. */
function swapLiveSlots(): void {
  const pLive = untracked(primarySlot.liveTurn);
  const sLive = untracked(secondarySlot.liveTurn);
  const pHasText = untracked(primarySlot.hasText);
  const sHasText = untracked(secondarySlot.hasText);
  const pHasThinking = untracked(primarySlot.hasThinking);
  const sHasThinking = untracked(secondarySlot.hasThinking);
  const pStreams = primarySlot.roundStreams;
  const sStreams = secondarySlot.roundStreams;

  primarySlot.roundStreams = sStreams;
  secondarySlot.roundStreams = pStreams;

  for (const info of pendingChannels.values()) {
    if (info.slot === primarySlot) info.slot = secondarySlot;
    else if (info.slot === secondarySlot) info.slot = primarySlot;
  }

  // The streams changed panes; drop both rate estimates so each pane re-measures
  // its own stream from the next chunk rather than inheriting the other's rate.
  clearSlotStreamRate(primarySlot);
  clearSlotStreamRate(secondarySlot);

  batch(() => {
    primarySlot.hasText.set(sHasText);
    primarySlot.hasThinking.set(sHasThinking);
    primarySlot.liveTurn.set(sLive);
    secondarySlot.hasText.set(pHasText);
    secondarySlot.hasThinking.set(pHasThinking);
    secondarySlot.liveTurn.set(pLive);
  });
}

/** Parks Pane 0's live turn and promotes Pane 1's live slot into Pane 0 in place. */
function promoteSecondaryLiveSlot(previousPrimaryId: string | null, previousPrimaryKey: string | null): void {
  parkSlotTurn(primarySlot, previousPrimaryId, previousPrimaryKey, false);

  const sLive = untracked(secondarySlot.liveTurn);
  const sHasText = untracked(secondarySlot.hasText);
  const sHasThinking = untracked(secondarySlot.hasThinking);
  const sStreams = secondarySlot.roundStreams;

  clearSlotStreams(primarySlot);
  // The promoted stream re-measures in Pane 0; Pane 1 keeps no rate of its own.
  clearSlotStreamRate(secondarySlot);
  primarySlot.roundStreams = sStreams;
  secondarySlot.roundStreams = new Map<string, RoundStreamEntry>();

  for (const info of pendingChannels.values()) {
    if (info.slot === secondarySlot) info.slot = primarySlot;
  }

  batch(() => {
    primarySlot.hasText.set(sHasText);
    primarySlot.hasThinking.set(sHasThinking);
    primarySlot.liveTurn.set(sLive);
    secondarySlot.hasText.set(false);
    secondarySlot.hasThinking.set(false);
    secondarySlot.liveTurn.set(null);
  });
}

function resumeSettlingSlot(slot: LivePaneSlot): void {
  const live = untracked(slot.liveTurn);
  const sessionId = live?.sessionId ?? slot.getSessionId();
  if (!sessionId) return;
  const origin = live ? (live.deviceId ?? "") : slot.getDeviceId();
  const key = keyOf(sessionId, origin);
  const settlingEntry = settlingTurns.get(key);
  if (!live?.settling && !settlingEntry) return;
  if (!slot.isActive(sessionId, origin)) return;
  const effectiveTurnId = settlingEntry?.turnId ?? live?.turnId ?? null;
  const afterPersist = settlingEntry?.afterPersist ?? false;
  const prevOrigin = eventOrigin;
  eventOrigin = origin;
  try {
    void settleSlotCompletedTurn(slot, sessionId, effectiveTurnId, afterPersist);
  } finally {
    eventOrigin = prevOrigin;
  }
}

function parkEvent(
  kind: "chunk" | "roundStarted" | "roundCompleted" | "superseded" | "tool" | "steering",
  payload: Record<string, unknown>,
): void {
  const sessionId = sessionOf(payload as { sessionId?: string });
  if (!sessionId) return;
  const turnId = turnOf(payload as { turnId?: string }) ?? runningTurns()[keyOf(sessionId)] ?? null;
  const roundId = roundOf(payload as { roundId?: string });
  const turn = parkedTurnFor(sessionId, turnId);
  switch (kind) {
    case "chunk": {
      const chunkPayload = payload as TextChunkPayload;
      const chunk = chunkPayload.text ?? chunkPayload.delta ?? chunkPayload.content ?? chunkPayload.chunk ?? "";
      if (!chunk) {
        if (chunkPayload.contentType === "thinking" && chunkPayload.isThinkingEnd === true) {
          const round = turn.rounds.find(item => item.meta.roundId === roundId);
          if (round) round.meta = { ...round.meta, thinkingEnded: true };
        }
        return;
      }
      const round = parkedRoundFor(turn, roundId, { attemptId: attemptOf(chunkPayload) });
      if (chunkPayload.contentType === "thinking") {
        round.thinking = appendBoundedParked(round.thinking, chunk);
        if (round.meta.thinkingStartedAt === undefined || chunkPayload.reasoningKind || chunkPayload.isThinkingEnd === true) {
          round.meta = {
            ...round.meta,
            ...(round.meta.thinkingStartedAt === undefined ? { thinkingStartedAt: Date.now() } : {}),
            ...(chunkPayload.reasoningKind ? { reasoningKind: chunkPayload.reasoningKind } : {}),
            ...(chunkPayload.isThinkingEnd === true ? { thinkingEnded: true } : {}),
          };
        }
      } else {
        round.text = appendBoundedParked(round.text, chunk);
      }
      return;
    }
    case "roundStarted": {
      const roundPayload = payload as ModelRoundEventPayload;
      const round = parkedRoundFor(turn, roundId, {
        roundIndex: roundPayload.roundIndex,
        effectiveModelName: roundPayload.effectiveModelName,
      });
      round.meta = {
        ...round.meta,
        ...(typeof roundPayload.roundIndex === "number" ? { roundIndex: roundPayload.roundIndex } : {}),
        ...(roundPayload.effectiveModelName ? { effectiveModelName: roundPayload.effectiveModelName } : {}),
        completed: false,
      };
      return;
    }
    case "roundCompleted": {
      const roundPayload = payload as ModelRoundEventPayload;
      const round = parkedRoundFor(turn, roundId);
      round.meta = {
        ...round.meta,
        completed: true,
        ...(typeof roundPayload.durationMs === "number" ? { durationMs: roundPayload.durationMs } : {}),
      };
      return;
    }
    case "superseded": {
      const round = turn.rounds.find(item => item.meta.roundId === roundId);
      if (!round) return;
      round.text = "";
      round.thinking = "";
      round.meta = { ...round.meta, tools: [], reviewTools: undefined, attemptId: undefined, thinkingStartedAt: undefined, thinkingEnded: undefined };
      return;
    }
    case "tool": {
      const envelope = payload as ToolEventEnvelope;
      const rawTool = envelope.toolEvent ?? envelope.tool_event;
      if (!rawTool || typeof rawTool !== "object") return;
      const round = parkedRoundFor(turn, roundId, { attemptId: attemptOf(envelope) });
      round.meta = applyToolEvent(round.meta, rawTool, round.text.length);
      return;
    }
    case "steering": {
      const steer = payload as SteeringEventPayload;
      const text = (steer.displayContent ?? steer.display_content ?? steer.content ?? "").trim();
      const id = String(steer.steeringId ?? steer.steering_id ?? `steer-${Date.now()}`);
      if (!text) return;
      turn.steeredMessages = turn.steeredMessages ?? [];
      if (!turn.steeredMessages.some(item => item.id === id)) {
        turn.steeredMessages.push({ id, text, createdAt: Date.now() });
      }
      return;
    }
  }
}

// ── Ownership guards & settlement ────────────────────────────────────────────

function activeTurnIdOf(sessionId: string, key = keyOf(sessionId)): string | null {
  const running = runningTurns()[key];
  if (running) return running;
  const slot = slotForSession(sessionId, eventOrigin);
  if (slot) {
    const live = slot.liveTurn();
    if (live && live.sessionId === sessionId && (live.deviceId ?? "") === eventOrigin && live.turnId) {
      return live.turnId;
    }
    const pending = slot.getPendingTurn();
    if (
      pending &&
      pending.sessionId === sessionId &&
      (!pending.sessionKey || pending.sessionKey === key) &&
      pending.turnId
    ) {
      return pending.turnId;
    }
    return null;
  }
  return parkedTurns.get(key)?.turnId ?? null;
}

function matchesSessionActiveTurn(sessionId: string, eventTurnId: string | null, key = keyOf(sessionId)): boolean {
  if (!eventTurnId || !sessionId) return true;
  const current = activeTurnIdOf(sessionId, key);
  if (!current) return true;
  return current === eventTurnId;
}

function isStaleTurnStreamEvent(sessionId: string, eventTurnId: string | null): boolean {
  if (!eventTurnId || !sessionId) return false;
  const active = activeTurnIdOf(sessionId);
  return Boolean(active && active !== eventTurnId);
}

function endTurn(payload: TurnEventPayload | null): void {
  const sessionId = sessionOf(payload);
  if (!sessionId) return;
  const key = keyOf(sessionId);
  const eventTurnId = turnOf(payload);
  if (!matchesSessionActiveTurn(sessionId, eventTurnId, key)) return;
  clearReviewQueue(key, eventTurnId ?? undefined);
  turnStarts.delete(key);
  runningTurns.update(current => {
    if (!(key in current)) return current;
    if (eventTurnId && current[key] && current[key] !== eventTurnId) return current;
    const next = { ...current };
    delete next[key];
    return next;
  });
}

/**
 * Atomically hands off a completed live turn to its persisted transcript record.
 * Strictly turn-ID fenced so an earlier turn's delayed `loadTurns` can NEVER
 * clear a newer submitting or running turn's user bubble or stream.
 */
async function settleSlotCompletedTurn(
  slot: LivePaneSlot,
  sessionId: string,
  turnId: string | null,
  afterPersist: boolean,
): Promise<void> {
  if (!sessionId || !slot.isActive(sessionId, eventOrigin)) return;
  const origin = eventOrigin;
  const key = keyOf(sessionId, origin);
  const effectiveTurnId = turnId ?? settlingTurns.get(key)?.turnId ?? slot.liveTurn()?.turnId ?? null;

  let settled = false;
  const loaded = await slot.loadTurns(sessionId, {
    silent: true,
    onCommit: list => {
      if (!slot.stillViewing(sessionId, origin)) {
        if (!effectiveTurnId || settlingTurns.get(key)?.turnId === effectiveTurnId) {
          settlingTurns.delete(key);
        }
        return;
      }
      const currentLive = slot.liveTurn();
      const currentRunning = slot.getRunningTurnId(key);
      const currentPending = slot.getPendingTurn();
      const pendingMatchesSession = Boolean(
        currentPending &&
          currentPending.sessionId === sessionId &&
          (!currentPending.sessionKey || currentPending.sessionKey === key),
      );

      // Guard: never wipe a newer live/running turn. Note that if `currentPending`
      // is already for a NEWER turn while `currentLive` is still displaying the
      // settling `effectiveTurnId`, we still hand `effectiveTurnId` off to
      // `visibleTurnRows` by clearing `liveTurn`, while leaving the newer
      // `pendingTurnState` untouched via the turn-ID fence below.
      if (effectiveTurnId) {
        const liveIsDifferent = Boolean(currentLive?.turnId && currentLive.turnId !== effectiveTurnId);
        const runningIsDifferent = Boolean(currentRunning && currentRunning !== effectiveTurnId);
        if (liveIsDifferent || runningIsDifferent) {
          if (settlingTurns.get(key)?.turnId === effectiveTurnId) settlingTurns.delete(key);
          return;
        }
      } else {
        if (
          currentRunning ||
          (currentLive && !currentLive.settling) ||
          (pendingMatchesSession && (!currentLive || currentPending!.turnId !== currentLive.turnId))
        ) {
          return;
        }
      }

      const matched = effectiveTurnId
        ? list.find(turn => turn.turnId === effectiveTurnId)
        : list[list.length - 1];
      const ready = matched ? matched.settled : afterPersist;
      if (!ready) return;

      if (settlingTurns.get(key)?.turnId === effectiveTurnId || !effectiveTurnId) {
        settlingTurns.delete(key);
      }
      if (!effectiveTurnId || !currentLive || currentLive.turnId === effectiveTurnId) {
        clearSlotStreams(slot);
        slot.liveTurn.set(null);
      }
      if (effectiveTurnId) {
        slot.clearPendingTurn(sessionId, key, effectiveTurnId);
      } else if (!pendingMatchesSession || !currentPending?.turnId) {
        slot.clearPendingTurn(sessionId, key);
      }
      settled = true;
    },
  });

  if (!slot.stillViewing(sessionId, origin) || loaded === null || !settled) return;
  markSessionSeenIfViewing(sessionId, undefined, origin, slot.getWorkspaceId() ?? undefined);
  void refreshSessionsSilently();
}

function settleSlotFromView(slot: LivePaneSlot, sessionId: string): void {
  const live = slot.liveTurn();
  const device = slot.getDeviceId();
  if (!live?.turnId || live.sessionId !== sessionId || !slot.stillViewing(sessionId, device)) return;
  if ((live.deviceId ?? "") !== device) return;
  const matched = slot.getTurns().find(turn => turn.turnId === live.turnId);
  if (!matched?.settled) return;
  const key = keyOf(sessionId, device);
  settlingTurns.delete(key);
  batch(() => {
    clearReviewQueue(key, live.turnId ?? undefined);
    if (slot.pane === 0 && runningTurnId() === live.turnId) runningTurnId.set(null);
    runningTurns.update(current => {
      if (current[key] !== live.turnId) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    clearSlotStreams(slot);
    slot.liveTurn.set(null);
    slot.clearPendingTurn(sessionId, key, live.turnId ?? undefined);
  });
  markSessionSeenIfViewing(sessionId, undefined, device, slot.getWorkspaceId() ?? undefined);
}

export function settleLiveTurnFromView(sessionId: string): void {
  settleSlotFromView(primarySlot, sessionId);
}

export function settleSecondaryLiveTurnFromView(sessionId: string): void {
  settleSlotFromView(secondarySlot, sessionId);
}

// ── Running-turn journal hydration & replay ──────────────────────────────────

type AgentEventHandler = (payload: never) => void;
const agentEventHandlers = new Map<string, AgentEventHandler>();
const replayFloors = new Map<string, { streamId: string; cursor: number }>();
const followedTurns = new Set<string>();
let snapshotStepStart: StepStartTime | undefined;

function followedTurnKey(sessionKey: string, turnId: string): string {
  return JSON.stringify([sessionKey, turnId]);
}

function rememberFollowedTurn(key: string, turnId: string): void {
  if (followedTurns.size >= 256) {
    const oldest = followedTurns.values().next().value;
    if (oldest !== undefined) followedTurns.delete(oldest);
  }
  followedTurns.add(followedTurnKey(key, turnId));
}

function admitLiveEvent(event: string, payload: unknown): unknown {
  const session = payload && typeof payload === "object" ? sessionOf(payload as { sessionId?: string }) : "";
  return admitRuntimeEvent(event, payload, replayFloors.get(keyOf(session)));
}

function onAgentEvent<T>(event: string, handler: (payload: T) => void): void {
  agentEventHandlers.set(event, handler as AgentEventHandler);
  listenEvent<T>(event, (payload, meta) => {
    const previous = eventOrigin;
    eventOrigin = meta.origin;
    try {
      const admitted = admitLiveEvent(event, payload);
      if (admitted === null) return;
      handler(admitted as T);
    } finally {
      eventOrigin = previous;
    }
  });
}

export function forgetFollowedTurns(): void {
  followedTurns.clear();
  parkedTurns.clear();
  settlingTurns.clear();
}

function hydrateSlotSnapshot(
  slot: LivePaneSlot,
  sessionId: string,
  device: string,
  snapshot: RunningTurnSnapshot,
): void {
  const turnId = snapshot.activeTurnId;
  if (!turnId || !slot.stillViewing(sessionId, device)) return;
  const live = slot.liveTurn();
  if (
    followedTurns.has(followedTurnKey(keyOf(sessionId, device), turnId)) &&
    live?.sessionId === sessionId &&
    (live.deviceId ?? "") === device &&
    live.turnId === turnId
  ) {
    return;
  }

  // Preserve any known user prompt/attachments in case the journal snapshot omitted DialogTurnStarted.
  const preservedPending = slot.getPendingTurn();
  const preservedUserText =
    (preservedPending && preservedPending.sessionId === sessionId && (!preservedPending.turnId || preservedPending.turnId === turnId)
      ? preservedPending.userText
      : "") || persistedUserTextForTurn(slot, turnId);
  const preservedImages =
    preservedPending && preservedPending.sessionId === sessionId ? preservedPending.images : undefined;

  const previousOrigin = eventOrigin;
  eventOrigin = device;
  snapshotStepStart = replayStepStartTime(
    live?.sessionId === sessionId && (live.deviceId ?? "") === device && live.turnId === turnId ? live.rounds : [],
  );
  try {
    batch(() => {
      clearSlotStreams(slot);
      slot.liveTurn.set(null);
      clearReviewQueue(keyOf(sessionId));
    });
    parkedTurns.delete(keyOf(sessionId));
    for (const event of snapshot.events ?? []) {
      const handler = agentEventHandlers.get(event.eventName);
      if (handler) (handler as (payload: unknown) => void)(event.payload);
    }
    // Guarantee running turn identity and userText survive even if snapshot omitted DialogTurnStarted.
    const hydratedKey = keyOf(sessionId, device);
    if (runningTurns()[hydratedKey] !== turnId) {
      runningTurns.update(current => ({ ...current, [hydratedKey]: turnId }));
    }
    slot.setRunningTurnId?.(turnId);
    const hydrated = slot.liveTurn();
    if (hydrated && !hydrated.userText && preservedUserText) {
      batch(() => {
        slot.liveTurn.set({ ...hydrated, userText: preservedUserText });
        slot.bindPendingTurnId(sessionId, turnId, preservedUserText, preservedImages);
      });
    }
    flushSlotStreams(slot);
  } finally {
    snapshotStepStart = undefined;
    eventOrigin = previousOrigin;
  }
  setReplayFloor(keyOf(sessionId, device), { streamId: snapshot.streamId, cursor: snapshot.cursor });
  rememberFollowedTurn(keyOf(sessionId, device), turnId);
}

export function hydrateRunningTurn(sessionId: string, snapshot: RunningTurnSnapshot): void {
  hydrateSlotSnapshot(primarySlot, sessionId, activeSessionDevice(), snapshot);
}

export function hydrateSecondaryRunningTurn(
  sessionId: string,
  device: string,
  snapshot: RunningTurnSnapshot,
): void {
  hydrateSlotSnapshot(secondarySlot, sessionId, device, snapshot);
}

// ── Slot event reducers (one shared implementation for Primary & Secondary) ──

// ── Live streaming rate estimate ─────────────────────────────────────────────
//
// The host reports token counts only when a round completes, so a live rate has
// to be estimated locally from text arrival. The estimate counts CJK-range
// characters as one token each and every other non-whitespace character as a
// quarter token (the common ~4-characters-per-token ratio). It is display-only
// ephemeral state: it is never persisted, never fed back to the backend, and a
// settled turn always re-renders from the host's own timing and tokens.

/** Do not paint a rate from less than this much streaming time (too noisy). */
const RATE_MIN_WINDOW_MS = 400;
/** Repaint the rate at most this often, so a fast stream does not thrash. */
const RATE_PAINT_MIN_GAP_MS = 300;

interface SlotRateProbe {
  roundId: string;
  /** Estimated output tokens received so far for this round. */
  tokens: number;
  /** First-chunk timestamp (ms) of this round; the rate window starts here. */
  startedMs: number;
  lastPaintMs: number;
}

const rateProbes = new Map<LivePaneSlot, SlotRateProbe>();

function slotRateSignal(slot: LivePaneSlot): Signal<number | null> {
  return slot.pane === 0 ? liveStreamRate : secondaryStreamRate;
}

/**
 * Estimated output tokens in a streamed chunk. Iterates code points so an
 * astral character counts once; CJK and related wide scripts count as one
 * token per character, other non-whitespace as a quarter token.
 */
function estimateStreamedTokens(text: string): number {
  let tokens = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i) ?? 0;
    if (code > 0xffff) i += 1; // skip the low surrogate of a pair
    if (code <= 0x20) continue; // ASCII whitespace and control
    if (
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x2e80 && code <= 0x303f) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xff60)
    ) {
      tokens += 1;
    } else {
      tokens += 0.25;
    }
  }
  return tokens;
}

function trackSlotStreamRate(slot: LivePaneSlot, roundId: string, chunk: string): void {
  if (!roundId || !chunk) return;
  // Wall-clock ms, the same source the elapsed-time UI reads, so the headless
  // fake clock drives it and the window stays testable.
  const now = Date.now();
  let probe = rateProbes.get(slot);
  if (!probe || probe.roundId !== roundId) {
    probe = { roundId, tokens: 0, startedMs: now, lastPaintMs: 0 };
    rateProbes.set(slot, probe);
    const rate = slotRateSignal(slot);
    if (rate() !== null) rate.set(null);
  }
  probe.tokens += estimateStreamedTokens(chunk);
  const elapsedMs = now - probe.startedMs;
  if (elapsedMs < RATE_MIN_WINDOW_MS || now - probe.lastPaintMs < RATE_PAINT_MIN_GAP_MS) return;
  probe.lastPaintMs = now;
  slotRateSignal(slot).set(probe.tokens / (elapsedMs / 1000));
}

function clearSlotStreamRate(slot: LivePaneSlot): void {
  if (!rateProbes.delete(slot)) return;
  const rate = slotRateSignal(slot);
  if (rate() !== null) rate.set(null);
}

function applyTextChunkToSlot(slot: LivePaneSlot, sessionId: string, payload: TextChunkPayload): void {
  const attemptId = attemptOf(payload);
  const isThinking = payload.contentType === "thinking";
  const roundId = roundOf(payload);
  const chunk = payload.text ?? payload.delta ?? payload.content ?? payload.chunk ?? "";

  if (!chunk) {
    if (isThinking && payload.isThinkingEnd === true) {
      batch(() => {
        const entry = slot.roundStreams.get(roundId);
        if (entry && commitChannelImmediate(entry.thinking)) {
          syncSlotContentFlags(slot);
        }
        stopDrainIfIdle();
        const current = slot.liveTurn();
        if (current && current.sessionId === sessionId) {
          const updated = upsertSlotRoundMeta(slot, current, roundId, meta =>
            meta.thinkingEnded ? meta : { ...meta, thinkingEnded: true },
          );
          if (updated !== current) slot.liveTurn.set(updated);
        }
      });
    }
    return;
  }

  // Measure arrival for the live rate estimate before any structural work; this
  // is display-only and never affects the rendered transcript content.
  trackSlotStreamRate(slot, roundId, chunk);

  const key = keyOf(sessionId);
  const turnId = turnOf(payload) ?? slot.getRunningTurnId(key);
  const current = slot.liveTurn();
  const sameLiveTurn =
    current !== null &&
    current.sessionId === sessionId &&
    (current.deviceId ?? "") === eventOrigin &&
    (!turnId || !current.turnId || current.turnId === turnId);
  const lastRound = sameLiveTurn ? current.rounds[current.rounds.length - 1] : undefined;
  const existingRound = lastRound?.roundId === roundId
    ? lastRound
    : sameLiveTurn ? current.rounds.find(item => item.roundId === roundId) : undefined;

  const needsStructuralUpdate =
    !sameLiveTurn ||
    (Boolean(turnId) && current.turnId !== turnId) ||
    !existingRound ||
    (Boolean(attemptId) && existingRound.attemptId !== attemptId) ||
    (isThinking && existingRound.thinkingStartedAt === undefined) ||
    (isThinking && Boolean(payload.reasoningKind) && existingRound.reasoningKind !== payload.reasoningKind) ||
    (isThinking && payload.isThinkingEnd === true && !existingRound.thinkingEnded);

  batch(() => {
    if (needsStructuralUpdate) {
      const base = ensureSlotTurn(slot, sessionId, turnId);
      const updated = upsertSlotRoundMeta(
        slot,
        base,
        roundId,
        meta => ({
          ...meta,
          ...(attemptId ? { attemptId } : {}),
          ...(isThinking && meta.thinkingStartedAt === undefined
            ? { thinkingStartedAt: (snapshotStepStart ?? Date.now)(roundId, attemptId) ?? null }
            : {}),
          ...(isThinking && payload.reasoningKind ? { reasoningKind: payload.reasoningKind } : {}),
          ...(isThinking && payload.isThinkingEnd === true ? { thinkingEnded: true } : {}),
        }),
        { attemptId },
      );
      slot.liveTurn.set(updated);
    }

    const entry = ensureSlotRoundStream(slot, roundId);
    if (isThinking) {
      appendToChannel(entry.thinking, chunk);
      if (payload.isThinkingEnd === true) {
        if (commitChannelImmediate(entry.thinking)) {
          markSlotContent(slot, true);
        }
        stopDrainIfIdle();
        return;
      }
    } else {
      if (entry.thinking.revealed < entry.thinking.target.length && commitChannelImmediate(entry.thinking)) {
        markSlotContent(slot, true);
      }
      appendToChannel(entry.text, chunk);
    }

    const channel = isThinking ? entry.thinking : entry.text;
    if (!shouldCoalesceToFrame()) {
      if (commitChannelImmediate(channel)) {
        markSlotContent(slot, isThinking);
      }
      return;
    }

    if (channel.revealed >= channel.target.length) return;
    if (!pendingChannels.has(channel)) pendingChannels.set(channel, { slot, thinking: isThinking });

    // Step once immediately when waking from idle (typically inside the wire coalescer's rAF)
    // so the very first chunk paints on this frame with zero extra frame latency.
    const nowMs = nowTimestampMs();
    if (drainRafId === null && nowMs - lastDrainCommitMs >= IMMEDIATE_STEP_MIN_GAP_MS) {
      const dtMs =
        lastDrainFrameMs === null
          ? FRAME_BUDGET_MS
          : Math.min(MAX_FRAME_DT_MS, Math.max(4, nowMs - lastDrainFrameMs));
      lastDrainFrameMs = nowMs;
      if (advanceChannel(channel, nowMs, dtMs, shouldSmoothStream(), isThinking)) {
        lastDrainCommitMs = nowMs;
        markSlotContent(slot, isThinking);
      }
      if (channel.revealed >= channel.target.length) pendingChannels.delete(channel);
      if (pendingChannels.size > 0) {
        scheduleDrainFrame();
      } else {
        lastDrainFrameMs = null;
        if (isStreamDraining()) isStreamDraining.set(false);
      }
      return;
    }

    scheduleDrainFrame();
  });
}

function applyRoundStartedToSlot(slot: LivePaneSlot, sessionId: string, payload: ModelRoundEventPayload): void {
  flushSlotStreams(slot);
  const turnId = turnOf(payload) ?? slot.getRunningTurnId(keyOf(sessionId));
  const roundId = roundOf(payload);
  batch(() => {
    const base = ensureSlotTurn(slot, sessionId, turnId);
    const updated = upsertSlotRoundMeta(
      slot,
      base,
      roundId,
      meta => ({
        ...meta,
        ...(typeof payload.roundIndex === "number" ? { roundIndex: payload.roundIndex } : {}),
        ...(typeof payload.effectiveModelName === "string" && payload.effectiveModelName
          ? { effectiveModelName: payload.effectiveModelName }
          : {}),
        completed: false,
      }),
      { roundIndex: payload.roundIndex, effectiveModelName: payload.effectiveModelName },
    );
    slot.liveTurn.set(updated);
  });
  if (sessionId && hasPendingSteeringForSession(sessionId)) {
    void loadQueueForSession(sessionId, true);
  }
}

function applyRoundCompletedToSlot(slot: LivePaneSlot, payload: ModelRoundEventPayload): void {
  finishSlotStreamsSmoothlyOrFlush(slot);
  const current = slot.liveTurn();
  if (!current) return;
  const roundId = roundOf(payload);
  batch(() => {
    const updated = upsertSlotRoundMeta(slot, current, roundId, meta => ({
      ...meta,
      completed: true,
      ...(typeof payload.effectiveModelName === "string" && payload.effectiveModelName
        ? { effectiveModelName: payload.effectiveModelName }
        : {}),
      ...(typeof payload.durationMs === "number" ? { durationMs: payload.durationMs } : {}),
    }));
    slot.liveTurn.set(updated);
  });
}

function applyAttemptSupersededToSlot(slot: LivePaneSlot, payload: ModelRoundEventPayload): void {
  const current = slot.liveTurn();
  if (!current) return;
  const roundId = roundOf(payload);
  batch(() => {
    const entry = slot.roundStreams.get(roundId);
    if (entry) {
      resetChannel(entry.thinking);
      resetChannel(entry.text);
    }
    // The accepted attempt changed; restart the live rate estimate for the round.
    clearSlotStreamRate(slot);
    const updated = upsertSlotRoundMeta(slot, current, roundId, meta => ({
      ...meta,
      tools: [],
      reviewTools: undefined,
      attemptId: undefined,
      thinkingStartedAt: undefined,
      thinkingEnded: undefined,
    }));
    slot.liveTurn.set(updated);
    syncSlotContentFlags(slot);
    stopDrainIfIdle();
  });
}

function applyToolEventToSlot(slot: LivePaneSlot, sessionId: string, payload: ToolEventEnvelope): void {
  const rawTool = payload.toolEvent ?? payload.tool_event;
  if (!rawTool || typeof rawTool !== "object") return;
  const toolRec = rawTool as Record<string, unknown>;
  const rawEventType = String(toolRec.event_type ?? toolRec.eventType ?? "").toLowerCase();
  const rawToolId = String(toolRec.tool_id ?? toolRec.toolId ?? "");
  if (
    rawToolId &&
    (rawEventType === "completed" ||
      rawEventType === "failed" ||
      rawEventType === "error" ||
      rawEventType === "cancelled" ||
      rawEventType === "canceled" ||
      rawEventType === "timedout" ||
      rawEventType === "timed_out")
  ) {
    dropQuestionByToolId(rawToolId, eventOrigin);
  }
  flushSlotStreams(slot);
  const turnId = turnOf(payload) ?? slot.getRunningTurnId(keyOf(sessionId));
  const roundId = roundOf(payload);
  const attemptId = attemptOf(payload);
  batch(() => {
    const base = ensureSlotTurn(slot, sessionId, turnId);
    const stream = ensureSlotRoundStream(slot, roundId);
    const updated = upsertSlotRoundMeta(
      slot,
      base,
      roundId,
      meta => {
        const nextMeta = applyToolEvent(meta, rawTool, stream.text.target.length, snapshotStepStart);
        setChannelTailOffset(stream.text, maxToolTextOffset(nextMeta.tools));
        return nextMeta;
      },
      { attemptId },
    );
    if (updated !== base || slot.liveTurn() !== base) {
      slot.liveTurn.set(updated);
    }
  });
}

function applySteeringToSlot(slot: LivePaneSlot, sessionId: string, payload: SteeringEventPayload): void {
  const text = (payload.displayContent ?? payload.display_content ?? payload.content ?? "").trim();
  if (!text) return;
  const turnId = turnOf(payload) ?? slot.getRunningTurnId(keyOf(sessionId));
  const steeringId = String(payload.steeringId ?? payload.steering_id ?? `steer-${Date.now()}`);
  batch(() => {
    const base = ensureSlotTurn(slot, sessionId, turnId);
    const existing = base.steeredMessages ?? [];
    if (existing.some(item => item.id === steeringId)) return;
    slot.liveTurn.set({
      ...base,
      steeredMessages: [...existing, { id: steeringId, text, createdAt: Date.now() }],
    });
  });
}

function applyTurnStartedToSlot(
  slot: LivePaneSlot,
  targetSession: string,
  running: string | null,
  userInput: string | undefined,
  dequeuedImages: ImageAttachment[],
  agentType?: string,
): void {
  settlingTurns.delete(keyOf(targetSession));
  batch(() => {
    if (targetSession && running) {
      slot.bindPendingTurnId(targetSession, running, userInput, dequeuedImages);
    }
    slot.setRunningTurnId?.(running);
    const existing = slot.liveTurn();
    const sameAlreadyStreaming = Boolean(
      existing &&
        running &&
        existing.sessionId === targetSession &&
        (existing.deviceId ?? "") === eventOrigin &&
        existing.turnId === running &&
        existing.rounds.length > 0,
    );
    const resolvedUserText = resolveUserTextForSlot(slot, targetSession, running, userInput);
    if (sameAlreadyStreaming && existing) {
      // Out-of-order round/chunk events arrived before `dialog-turn-started`:
      // preserve rounds and stream buffers while attaching userText.
      slot.liveTurn.set({
        ...existing,
        agentType: agentType ?? existing.agentType,
        userText: resolvedUserText || existing.userText,
        settling: false,
      });
    } else {
      clearSlotStreams(slot);
      slot.liveTurn.set({
        sessionId: targetSession,
        deviceId: eventOrigin,
        turnId: running,
        agentType,
        userText: resolvedUserText,
        rounds: [],
        settling: false,
      });
    }
  });
}

// ── Global event subscription ────────────────────────────────────────────────

let subscribed = false;

export function subscribeAgentEvents(): void {
  if (subscribed) return;
  subscribed = true;

  onStreamCleared(() => {
    resetLiveTurn(activeSessionKey() ?? undefined);
  });

  onSecondaryStreamCleared(() => {
    resetSecondaryLiveTurn(secondarySessionKey() ?? undefined);
  });

  onSessionSwitch((phase, sessionId, key) => {
    if (phase === "leave") parkSlotTurn(primarySlot, sessionId, key, false);
    else if (phase === "enter") restoreSlotTurn(primarySlot, sessionId, key);
    else {
      clearReviewQueueOrigins(null);
      resetParkedTurns();
    }
  });

  onSecondarySessionSwitch((phase, sessionId, key) => {
    if (phase === "leave" || phase === "close") parkSlotTurn(secondarySlot, sessionId, key, true);
    else if (phase === "enter") restoreSlotTurn(secondarySlot, sessionId, key);
  });

  onSplitPaneTransfer(event => {
    if (event.kind === "swap") swapLiveSlots();
    else promoteSecondaryLiveSlot(event.previousPrimaryId, event.previousPrimaryKey);
  });

  onSplitPaneTransferSettled(event => {
    resumeSettlingSlot(primarySlot);
    if (event.kind === "swap") resumeSettlingSlot(secondarySlot);
  });

  onRunningTurnSnapshot(hydrateRunningTurn);
  onSecondaryRunningTurnSnapshot(hydrateSecondaryRunningTurn);

  onAgentEvent<TextChunkPayload>("agentic://text-chunk", payload => {
    if (!payload) return;
    const attemptId = attemptOf(payload);
    if (attemptId && supersededAttempts.has(attemptId)) return;
    const explicitSession = sessionOf(payload);
    const rawSession = explicitSession || activeSessionId() || "";
    if (isStaleTurnStreamEvent(rawSession, turnOf(payload))) return;

    const slot = explicitSession ? slotForSession(explicitSession) : primarySlot;
    if (slot) {
      applyTextChunkToSlot(slot, rawSession, payload);
      return;
    }
    if (explicitSession) parkEvent("chunk", payload as Record<string, unknown>);
  });

  onAgentEvent<ModelRoundEventPayload>("agentic://model-round-started", payload => {
    if (!payload) return;
    const explicitSession = sessionOf(payload);
    const rawSession = explicitSession || activeSessionId() || "";
    if (isStaleTurnStreamEvent(rawSession, turnOf(payload))) return;

    const slot = explicitSession ? slotForSession(explicitSession) : primarySlot;
    if (slot) {
      applyRoundStartedToSlot(slot, rawSession, payload);
      return;
    }
    if (explicitSession) parkEvent("roundStarted", payload as Record<string, unknown>);
  });

  onAgentEvent<ModelRoundEventPayload>("agentic://model-round-completed", payload => {
    if (!payload) return;
    const explicitSession = sessionOf(payload);
    const rawSession = explicitSession || activeSessionId() || "";
    if (isStaleTurnStreamEvent(rawSession, turnOf(payload))) return;

    const slot = explicitSession ? slotForSession(explicitSession) : primarySlot;
    if (slot) {
      applyRoundCompletedToSlot(slot, payload);
      return;
    }
    if (explicitSession) parkEvent("roundCompleted", payload as Record<string, unknown>);
  });

  onAgentEvent<ModelRoundEventPayload>("agentic://model-round-attempt-superseded", payload => {
    if (!payload) return;
    const failedAttempt = payload.diagnostic?.attemptId ?? payload.diagnostic?.attempt_id;
    if (typeof failedAttempt === "string" && failedAttempt) recordSupersededAttempt(failedAttempt);
    const explicitSession = sessionOf(payload);
    const slot = explicitSession ? slotForSession(explicitSession) : primarySlot;
    if (slot) {
      applyAttemptSupersededToSlot(slot, payload);
      return;
    }
    if (explicitSession) parkEvent("superseded", payload as Record<string, unknown>);
  });

  onAgentEvent<{ sessionId?: string; turnId?: string; queueState?: ReviewQueueSample }>(
    "agentic://deep-review-queue-state-changed",
    payload => {
      const sessionId = sessionOf(payload);
      const turnId = turnOf(payload);
      if (!sessionId || !turnId || !payload?.queueState || activeTurnIdOf(sessionId) !== turnId) return;
      applyReviewQueueSample(keyOf(sessionId), eventOrigin, turnId, payload.queueState);
    },
  );

  onAgentEvent<ToolEventEnvelope>("agentic://tool-event", payload => {
    if (!payload) return;
    const attemptId = attemptOf(payload);
    if (attemptId && supersededAttempts.has(attemptId)) return;
    const explicitSession = sessionOf(payload);
    const rawSession = explicitSession || activeSessionId() || "";
    const reviewTurn = turnOf(payload);
    if (isStaleTurnStreamEvent(rawSession, reviewTurn)) return;

    const reviewTool = (payload.toolEvent ?? payload.tool_event) as Record<string, unknown> | undefined;
    const reviewToolId = reviewTool?.tool_id ?? reviewTool?.toolId;
    const reviewToolEvent = String(reviewTool?.event_type ?? reviewTool?.eventType ?? "").toLowerCase();
    if (
      reviewTurn &&
      typeof reviewToolId === "string" &&
      /^(completed|failed|error|cancelled|canceled|rejected|timed_?out)$/.test(reviewToolEvent)
    ) {
      removeReviewWait(keyOf(rawSession), reviewTurn, reviewToolId);
    }

    const slot = explicitSession ? slotForSession(explicitSession) : primarySlot;
    if (slot) {
      applyToolEventToSlot(slot, rawSession, payload);
      return;
    }
    if (explicitSession) parkEvent("tool", payload as Record<string, unknown>);
  });

  onAgentEvent<SteeringEventPayload>("agentic://user-steering-injected", payload => {
    if (!payload) return;
    const explicitSession = sessionOf(payload);
    const rawSession = explicitSession || activeSessionId() || "";
    if (!rawSession || isStaleTurnStreamEvent(rawSession, turnOf(payload))) return;

    const slot = explicitSession ? slotForSession(explicitSession) : primarySlot;
    if (slot) {
      applySteeringToSlot(slot, rawSession, payload);
      return;
    }
    if (explicitSession) parkEvent("steering", payload as Record<string, unknown>);
  });

  onAgentEvent<TurnEventPayload>("agentic://dialog-turn-started", payload => {
    const running = turnOf(payload);
    const sessionId = sessionOf(payload);
    const key = keyOf(sessionId);
    const slot = sessionId ? slotForSession(sessionId) : primarySlot;
    // Journal events carry the runtime-owned client id. The handoff request
    // itself is only a draft and cannot establish the agent that ran.
    const meta = payload?.userMessageMetadata;
    const agentType = payload?.agentType ?? (meta?.acpRuntimeOwnsHistory && meta.acpClientId
      ? `acp:${meta.acpClientId}` : undefined);
    if (sessionId && running && agentType && isAcpAgentType(agentType)) {
      if (!snapshotStepStart) {
        if (followedTurns.has(followedTurnKey(key, running))
          || slot?.getTurns().some(turn => turn.turnId === running && turn.settled)) return;
        // An older start can arrive for the first time after a newer client
        // took over. The host journal orders these even outside the loaded page.
        const cursor = runtimeEventCursor(payload);
        if (cursor) setReplayFloor(key, cursor);
      }
      bindAcpTurnAgent(sessionId, eventOrigin, agentType);
    }
    if (sessionId && running) recordPlanBuildTurn(keyOf(sessionId), running, "building");
    if (sessionId) clearPromptSuggestion(sessionId, eventOrigin);

    const queueSession = sessionId || activeSessionId() || "";
    let dequeuedImages: ImageAttachment[] = [];
    if (queueSession && running) {
      const hadQueued = queueForSession(queueSession).length > 0;
      dequeuedImages = markQueuedTurnStarted(queueSession, running);
      if (hadQueued) void loadQueueForSession(queueSession, true);
    }

    if (running && !snapshotStepStart) rememberFollowedTurn(key, running);

    if (sessionId) {
      turnStarts.set(key, Date.now());
      clearReviewQueue(key);
      clearSessionFailed(sessionId, eventOrigin);
      recordSubagentTurnStarted(key);
      runningTurns.update(current => {
        const next = { ...current };
        if (running) next[key] = running;
        else delete next[key];
        return next;
      });
    }

    const userInput =
      typeof payload?.originalUserInput === "string" && payload.originalUserInput.trim()
        ? payload.originalUserInput
        : typeof payload?.userInput === "string" && payload.userInput.trim()
          ? payload.userInput
          : typeof payload?.user_input === "string" && payload.user_input.trim()
            ? payload.user_input
            : undefined;

    const preview = running ? steeringBubblesFor(key).find(bubble => bubble.turnId === running) : undefined;
    if (slot) {
      const targetSession = sessionId || slot.getSessionId() || "";
      batch(() => {
        if (preview) {
          slot.setPendingTurn(targetSession, preview.text, preview.turnId, preview.images);
          dismissSteeringBubble(key, preview.turnId);
        }
        applyTurnStartedToSlot(slot, targetSession, running, userInput, dequeuedImages, agentType);
      });
      return;
    }
    if (preview) {
      dequeuedImages = preview.images;
      dismissSteeringBubble(key, preview.turnId);
    }

    if (sessionId) {
      const existingParked = parkedTurns.get(key);
      parkedTurns.set(key, {
        sessionId,
        turnId: running,
        agentType,
        userText: preview?.text ?? userInput ?? existingParked?.userText ?? "",
        ...(dequeuedImages.length
          ? { images: dequeuedImages }
          : existingParked?.images
            ? { images: existingParked.images }
            : {}),
        ...(existingParked?.referenceDraft ? { referenceDraft: existingParked.referenceDraft } : {}),
        rounds: [],
      });
    }
  });

  const handleTerminalTurnEvent = (
    kind: "completed" | "cancelled" | "interrupted" | "failed",
    payload: TurnEventPayload | null,
  ) => {
    const rawSession = sessionOf(payload);
    const sessionId = rawSession || activeSessionId() || "";
    const eventTurnId = turnOf(payload);
    const drainQueue = true;

    if (rawSession && eventTurnId) {
      recordPlanBuildTurn(
        keyOf(rawSession),
        eventTurnId,
        kind === "completed" && payload?.success !== false ? "built" : "failed",
      );
    }

    if (sessionId && !matchesSessionActiveTurn(sessionId, eventTurnId)) {
      if (drainQueue) void loadQueueForSession(sessionId, true);
      return;
    }

    endTurn(payload);
    if (sessionId) {
      recordSubagentTurnEnded(keyOf(sessionId), kind);
      clearQuestionsForSession(sessionId, eventOrigin);
      clearPermissionsForSession(sessionId, eventOrigin);
      if (kind === "completed") clearSessionFailed(sessionId, eventOrigin);
    }

    const slot = rawSession ? slotForSession(rawSession) : primarySlot;
    if (!slot) {
      if (kind === "failed" && rawSession) markSessionFailed(rawSession, eventOrigin);
      if (rawSession) {
        const key = keyOf(rawSession);
        const parked = parkedTurns.get(key);
        if (!eventTurnId || !parked?.turnId || parked.turnId === eventTurnId) {
          parkedTurns.delete(key);
        }
        if (drainQueue) void loadQueueForSession(rawSession, true);
      }
      return;
    }

    if (kind === "completed") finishSlotStreamsSmoothlyOrFlush(slot);
    else flushSlotStreams(slot);

    const effectiveTurnId = eventTurnId ?? slot.liveTurn()?.turnId ?? (slot.pane === 0 ? runningTurnId() : null);
    const message = kind === "failed" ? payload?.error ?? payload?.message ?? payload?.reason : undefined;

    batch(() => {
      slot.setRunningTurnId?.(null);
      // The turn stopped streaming; the settled record carries real metrics.
      clearSlotStreamRate(slot);
      const currentLive = slot.liveTurn();
      if (currentLive && (!effectiveTurnId || !currentLive.turnId || currentLive.turnId === effectiveTurnId)) {
        slot.liveTurn.set({ ...currentLive, settling: true });
      }
      if (typeof message === "string" && message.trim()) {
        slot.setTurnError(message.trim());
      }
    });

    if (sessionId) {
      settlingTurns.set(keyOf(sessionId), { turnId: effectiveTurnId, afterPersist: kind !== "completed" });
      void settleSlotCompletedTurn(slot, sessionId, effectiveTurnId, kind !== "completed");
      if (drainQueue) void loadQueueForSession(sessionId, true);
    } else {
      batch(() => {
        clearSlotStreams(slot);
        slot.liveTurn.set(null);
        if (kind === "failed") slot.clearPendingTurn();
      });
    }
  };

  onAgentEvent<TurnEventPayload>("agentic://dialog-turn-completed", payload => {
    handleTerminalTurnEvent("completed", payload);
  });
  onAgentEvent<TurnEventPayload>("agentic://dialog-turn-cancelled", payload => {
    handleTerminalTurnEvent("cancelled", payload);
  });
  onAgentEvent<TurnEventPayload>("agentic://dialog-turn-interrupted", payload => {
    handleTerminalTurnEvent("interrupted", payload);
  });
  onAgentEvent<TurnEventPayload>("agentic://dialog-turn-failed", payload => {
    handleTerminalTurnEvent("failed", payload);
  });

  onAgentEvent<{
    sessionId?: string;
    session_id?: string;
    parentSessionId?: string;
    parent_session_id?: string;
    parentToolCallId?: string;
    parent_tool_call_id?: string;
    agentType?: string;
    agent_type?: string;
    modelId?: string;
    model_id?: string;
    focusedReviewDisplayLabel?: string;
    focused_review_display_label?: string;
  }>("agentic://subagent-session-linked", payload => {
    const childSessionId = sessionOf(payload);
    const parentSessionId =
      (typeof payload?.parentSessionId === "string" && payload.parentSessionId) ||
      (typeof payload?.parent_session_id === "string" && payload.parent_session_id) ||
      "";
    const parentToolCallId =
      (typeof payload?.parentToolCallId === "string" && payload.parentToolCallId) ||
      (typeof payload?.parent_tool_call_id === "string" && payload.parent_tool_call_id) ||
      "";
    if (!childSessionId || !parentSessionId || !parentToolCallId) return;
    linkSubagentSession({
      sessionId: childSessionId,
      parentSessionId,
      parentToolCallId,
      deviceId: eventOrigin,
      agentType:
        (typeof payload?.agentType === "string" && payload.agentType) ||
        (typeof payload?.agent_type === "string" && payload.agent_type) ||
        undefined,
      modelId:
        (typeof payload?.modelId === "string" && payload.modelId) ||
        (typeof payload?.model_id === "string" && payload.model_id) ||
        undefined,
      focusedReviewDisplayLabel:
        (typeof payload?.focusedReviewDisplayLabel === "string" && payload.focusedReviewDisplayLabel) ||
        (typeof payload?.focused_review_display_label === "string" && payload.focused_review_display_label) ||
        undefined,
    });
  });

  onAgentEvent<SessionHistoryChangedPayload>("agentic://session-history-changed", payload => {
    const sessionId = sessionOf(payload);
    const settledTurnId =
      typeof payload?.settledTurnId === "string"
        ? payload.settledTurnId
        : typeof payload?.settled_turn_id === "string"
          ? payload.settled_turn_id
          : null;
    if (!sessionId) return;
    invalidateSessionLineage(keyOf(sessionId));

    const slot = slotForSession(sessionId);
    if (slot) {
      const origin = eventOrigin;
      const key = keyOf(sessionId);
      if (settlingTurns.has(key) || slot.liveTurn()?.settling) {
        const existing = settlingTurns.get(key);
        settlingTurns.set(key, {
          turnId: settledTurnId ?? existing?.turnId ?? slot.liveTurn()?.turnId ?? null,
          afterPersist: true,
        });
        void settleSlotCompletedTurn(slot, sessionId, settledTurnId, true);
      } else if (!slot.getRunningTurnId(key)) {
        void slot.loadTurns(sessionId, { silent: true }).then(loaded => {
          if (loaded !== null && settledTurnId && slot.stillViewing(sessionId, origin)) {
            markSessionSeenIfViewing(sessionId, undefined, origin, slot.getWorkspaceId() ?? undefined);
          }
        });
      }
    }
    void refreshSessionsSilently();
  });

  onAgentEvent<TurnEventPayload>("agentic://dialog-turn-recovered", payload => {
    const sessionId = sessionOf(payload);
    const turnId = turnOf(payload);
    if (sessionId && turnId) {
      const key = keyOf(sessionId);
      runningTurns.update(current => ({ ...current, [key]: turnId }));
      if (!turnStarts.has(key)) turnStarts.set(key, Date.now());
    }
    if (sessionId && !primarySlot.isActive(sessionId, eventOrigin)) return;
    if (turnId) runningTurnId.set(turnId);
  });

  onAgentEvent<SessionTitleGeneratedPayload>("session_title_generated", payload => {
    const sessionId = sessionOf(payload);
    const title = typeof payload?.title === "string" ? payload.title.trim() : "";
    if (!sessionId || !title || eventOrigin !== deviceContext()) return;
    patchSessionTitle(sessionId, title);
  });

  onAgentEvent<{
    sessionId?: string;
    session_id?: string;
    sourceTurnId?: string;
    source_turn_id?: string;
    suggestion?: string;
  }>("agentic://prompt-suggestion", payload => {
    const sessionId = sessionOf(payload);
    const sourceTurnId =
      (typeof payload?.sourceTurnId === "string" && payload.sourceTurnId) ||
      (typeof payload?.source_turn_id === "string" && payload.source_turn_id) ||
      "";
    const suggestion = typeof payload?.suggestion === "string" ? payload.suggestion : "";
    if (!sessionId || !sourceTurnId || !suggestion.trim()) return;
    setPromptSuggestion(sessionId, sourceTurnId, suggestion, eventOrigin);
  });

  onAgentEvent<SessionCreatedPayload>("agentic://session-created", payload => {
    const sessionId = sessionOf(payload);
    if (!sessionId || eventOrigin !== deviceContext()) return;
    const wsId = payload?.workspaceId ?? payload?.workspace_id;
    const activeWs = activeWorkspaceId();
    if (wsId && activeWs && wsId !== activeWs) return;
    upsertSessionFromEvent({
      sessionId,
      sessionName:
        (typeof payload?.sessionName === "string" && payload.sessionName) ||
        (typeof payload?.session_name === "string" && payload.session_name) ||
        "New session",
      agentType:
        (typeof payload?.agentType === "string" && payload.agentType) ||
        (typeof payload?.agent_type === "string" && payload.agent_type) ||
        undefined,
      workspaceId: wsId || activeWs || undefined,
      status: "active",
      persistedStatus: "active",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      lastUpdated: Date.now(),
      messageCount: 0,
    });
  });

  onAgentEvent<TurnEventPayload>("agentic://session-deleted", payload => {
    const sessionId = sessionOf(payload);
    if (!sessionId) return;
    const key = keyOf(sessionId);
    parkedTurns.delete(key);
    settlingTurns.delete(key);
    replayFloors.delete(key);
    turnStarts.delete(sessionKey(sessionId, eventOrigin));
    runningTurns.update(current => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    forgetSessionStatus(sessionId, eventOrigin);
    forgetSubagentSession(key);
    clearPromptSuggestion(sessionId, eventOrigin);
    forgetComposerDraft(sessionKey(sessionId, eventOrigin));
    dismissSteeringBubble(key);
    forgetQueueForSession(sessionId);
    clearReviewQueue(key);
    removeSessionFromEvent(sessionId, eventOrigin);
  });
}

// Side questions ("by the way", wave 22 P5). `btw_ask_stream` runs a question
// as an ephemeral child of the open session on the device that runs it: the
// child reuses the parent's context, streams through the normal agentic events
// under the child session id this client names, and never enters the parent's
// transcript or sidebar. After confirmation and any required `btw_cancel`
// acknowledgement, closing the pane releases its ephemeral state.

import { batch, signal, Storage, untracked } from "nsh";
import {
  buildAttachmentContexts,
  composerMessage,
  type FileAttachment,
  type ImageAttachment,
} from "./attachmentStore";
import { replayStepStartTime, type StepStartTime } from "./liveToolEvents";
import type { LiveModelRound } from "./agentEvents";
import { copySession, type SessionTranscriptView, type TranscriptTurnView } from "./api";
import { captureSessionDraft } from "./composerDraftStore";
import { chooseSessionPermissionMode, contextUsage, restoreContextUsage } from "./composerStatusStore";
import type { PermissionMode } from "./permissionPolicyStore";
import { admitRuntimeEvent, type RuntimeReplayFloor } from "./runtimeEventReplay";
import { sideQuestionOpen, splitPaneOpen } from "./sessionIdentity";
import {
  mergeSessionReferences,
  sessionReferenceDraft,
  sessionReferenceKey,
  type SessionReferenceCandidate,
  type SessionReferenceDraft,
} from "./sessionReferences";
import { reduceSideQuestionRounds, SIDE_QUESTION_EVENTS } from "./sideQuestionEvents";
import { focusedPane, refreshCreatedSessionRow, sessionKey, workspaces } from "./state";
import { noteTranscriptSource } from "./toolDetailStore";
import { backendConnection, fleetActive, invokeCommand, listenEvent } from "./bridge";
import { isMissingCommand } from "./settingsMutations";

export { sideQuestionOpen } from "./sessionIdentity";

export type SideQuestionState = "idle" | "running" | "done" | "failed" | "cancelled";

export interface SideQuestion {
  requestId: string;
  childSessionId: string;
  parentSessionId: string;
  deviceId: string;
  question: string;
  workspaceId?: string;
  turnId?: string;
  rounds: LiveModelRound[];
  transcript?: TranscriptTurnView;
  startedAt: number;
  images?: ImageAttachment[];
  referenceDraft?: SessionReferenceDraft;
  composerPresentation?: unknown;
  answer: string;
  state: SideQuestionState;
  error?: string;
}

export const sideQuestionDraft = signal("");
export const sideQuestionImageAttachments = signal<ImageAttachment[]>([]);
export const sideQuestionFileAttachments = signal<FileAttachment[]>([]);
export const sideQuestionSessionReferences = signal<SessionReferenceCandidate[]>([]);
export const sideQuestionModelOverride = signal<string | null>(null);
/** `undefined` inherits the parent session's reasoning preset; `null` selects the model default. */
export const sideQuestionReasoningOverride = signal<string | null | undefined>(undefined);
/** A side question can try several models without changing its parent's selections. */
const sideQuestionContexts = signal<ReadonlyMap<string, number>>(new Map());
export function sideQuestionContextLengthOverride(modelId: string | null): number | null {
  return modelId ? sideQuestionContexts().get(modelId) ?? null : null;
}
export function setSideQuestionContextLength(modelId: string | null, tokens: number): void {
  if (modelId) sideQuestionContexts.update(current => new Map(current).set(modelId, tokens));
}
/** Pre-creation permission override applied as soon as the ephemeral child session is admitted. */
export const sideQuestionPermissionOverride = signal<PermissionMode | null | undefined>(undefined);
export const sideQuestion = signal<SideQuestion | null>(null);
/** Multi-turn ephemeral messages inside the active BTW side-question pane. */
export const sideQuestionHistory = signal<SideQuestion[]>([]);
/** Active ephemeral child session ID reused for follow-up turns in this side pane. */
export const sideQuestionChildId = signal<string | null>(null);
/** Parent session that spawned the current ephemeral side thread. */
export const sideQuestionParentId = signal<string | null>(null);
export interface SideQuestionTarget {
  sessionId: string;
  deviceId: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  modelId?: string | null;
  reasoningPreset?: string | null;
  hasExplicitReasoning?: boolean;
  contextWindowOverride?: number | null;
}
export const sideQuestionTarget = signal<SideQuestionTarget | null>(null);
/** Set when the session's host predates `btw_ask_stream`. */
export const sideQuestionUnsupported = signal(false);

const SKIP_CLOSE_CONFIRMATION_KEY = "openbitfun:preferences:skip-btw-close-confirmation:v1";
export const confirmBtwClose = signal(true);
let preferenceEdited = false;
let preferenceWrite = Promise.resolve();

export async function loadBtwClosePreference(): Promise<void> {
  try {
    const saved = await Storage.getItem(SKIP_CLOSE_CONFIRMATION_KEY);
    if (!preferenceEdited) confirmBtwClose.set(saved !== "true");
  } catch {
    // Keep confirmation enabled if storage is unavailable.
  }
}

export function setConfirmBtwClose(enabled: boolean): void {
  preferenceEdited = true;
  confirmBtwClose.set(enabled);
  preferenceWrite = preferenceWrite.then(async () => {
    if (enabled) await Storage.removeItem(SKIP_CLOSE_CONFIRMATION_KEY);
    else await Storage.setItem(SKIP_CLOSE_CONFIRMATION_KEY, "true");
  }).catch(() => {
    // The preference still applies in this window.
  });
}

interface SideQuestionCloseRequest {
  action: "close" | "replace" | "reset";
  afterClose?: () => void;
}
export const sideQuestionCloseRequest = signal<SideQuestionCloseRequest | null>(null);
export const sideQuestionClosing = signal(false);
export const sideQuestionStopError = signal("");
export const sideQuestionStopping = signal(false);
let admission: Promise<unknown> | undefined;
let cancellation: Promise<boolean> | undefined;

export function requestSideQuestionClose(
  afterClose?: () => void,
  action: SideQuestionCloseRequest["action"] = "close",
): void {
  if (!sideQuestionOpen() || sideQuestionClosing() || sideQuestionCloseRequest()) return;
  const request = { action, afterClose };
  if (confirmBtwClose()) sideQuestionCloseRequest.set(request);
  else void finishSideQuestionClose(request, false);
}

export function dismissSideQuestionClose(): void {
  if (!sideQuestionClosing()) sideQuestionCloseRequest.set(null);
}

export async function acceptSideQuestionClose(skipNextTime: boolean): Promise<void> {
  const request = sideQuestionCloseRequest();
  if (!request || sideQuestionClosing()) return;
  await finishSideQuestionClose(request, skipNextTime);
}

async function finishSideQuestionClose(request: SideQuestionCloseRequest, skipNextTime: boolean): Promise<void> {
  sideQuestionClosing.set(true);
  try {
    if (sideQuestion()?.state === "running" && !await cancelSideQuestion()) return;
    batch(() => {
      resetSideQuestionThread();
      if (request.action !== "reset") {
        sideQuestionOpen.set(false);
        sideQuestionTarget.set(null);
        focusedPane.set(0);
      }
      sideQuestionCloseRequest.set(null);
      if (skipNextTime) setConfirmBtwClose(false);
    });
  } finally {
    sideQuestionClosing.set(false);
  }
  request.afterClose?.();
}

/** Save the host's whole child transcript, then hand the pane and its draft to the new session. */
export async function saveSideQuestionAsSession(
  openSaved: (sessionId: string, deviceId: string, workspaceId: string) => void,
): Promise<void> {
  const current = sideQuestion();
  if (!current?.workspaceId || current.state === "running" || sideQuestionUnsupported() ||
      sideQuestionClosing() || sideQuestionStopping() || sideQuestionCloseRequest()) return;
  const { childSessionId, deviceId, workspaceId } = current;
  const connection = backendConnection();
  sideQuestionClosing.set(true);
  try {
    const saved = await copySession(childSessionId, workspaceId, { target: deviceId });
    if (connection !== backendConnection()) return;
    if (!saved?.sessionId) throw new Error("Missing session ID in copy_session response");
    const id = saved.sessionId;
    refreshCreatedSessionRow(workspaceId, deviceId, id);
    if (!sideQuestionOpen() || sideQuestionChildId() !== childSessionId) return;
    batch(() => {
      captureSessionDraft(sessionKey(id, deviceId)).update(() => ({
        text: sideQuestionDraft(), images: sideQuestionImageAttachments(),
        files: sideQuestionFileAttachments(), references: sideQuestionSessionReferences(),
      }));
      resetSideQuestion();
      openSaved(id, deviceId, workspaceId);
    });
  } finally {
    sideQuestionClosing.set(false);
  }
}

export function addSideQuestionImageAttachment(item: ImageAttachment): void {
  sideQuestionImageAttachments.update(list => (list.some(x => x.id === item.id) ? list : [...list, item]));
}

export function removeSideQuestionImageAttachment(id: string): void {
  sideQuestionImageAttachments.update(list => list.filter(item => item.id !== id));
}

export function addSideQuestionFileAttachment(item: FileAttachment): void {
  sideQuestionFileAttachments.update(list => (list.some(x => x.path === item.path) ? list : [...list, item]));
}

export function removeSideQuestionFileAttachment(id: string): void {
  sideQuestionFileAttachments.update(list => list.filter(item => item.id !== id));
}

export function addSideQuestionSessionReference(reference: SessionReferenceCandidate): void {
  sideQuestionSessionReferences.update(list => mergeSessionReferences(list, [reference]));
}

export function removeSideQuestionSessionReference(key: string): void {
  sideQuestionSessionReferences.update(list => list.filter(item => sessionReferenceKey(item) !== key));
}

function clearSideQuestionAttachments(): void {
  sideQuestionImageAttachments.set([]);
  sideQuestionFileAttachments.set([]);
  sideQuestionSessionReferences.set([]);
}

function newId(prefix: string): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return `${prefix}_${cryptoObj.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 48 ? `${line.slice(0, 48)}…` : line;
}

export function openSideQuestion(target: SideQuestionTarget, question: string, onOpen?: () => void): void {
  if (sideQuestionClosing() || sideQuestionCloseRequest()) return;
  const previous = sideQuestionTarget();
  if (previous && (previous.sessionId !== target.sessionId || previous.deviceId !== target.deviceId)) {
    requestSideQuestionClose(() => openSideQuestion(target, question, onOpen), "replace");
    return;
  }
  batch(() => {
    sideQuestionTarget.set(target);
    sideQuestionUnsupported.set(false);
    sideQuestionOpen.set(true);
    focusedPane.set(1);
  });
  onOpen?.();
  if (question) void askSideQuestion(target, question);
}

/** Starts a fresh ephemeral side-question thread while keeping the split pane open. */
function resetSideQuestionThread(): void {
  replayFloor = undefined;
  supersededAttempts.clear();
  refreshRequested = false;
  pendingRead = null;
  batch(() => {
    sideQuestion.set(null);
    sideQuestionHistory.set([]);
    sideQuestionChildId.set(null);
    sideQuestionParentId.set(null);
    sideQuestionDraft.set("");
    clearSideQuestionAttachments();
    sideQuestionModelOverride.set(null);
    sideQuestionReasoningOverride.set(undefined);
    sideQuestionContexts.set(new Map());
    sideQuestionPermissionOverride.set(undefined);
    sideQuestionUnsupported.set(false);
    sideQuestionStopError.set("");
  });
}

function updateTurnEntry(requestId: string, updater: (entry: SideQuestion) => SideQuestion): void {
  batch(() => {
    const current = sideQuestion();
    if (current && current.requestId === requestId) {
      sideQuestion.set(updater(current));
    }
    sideQuestionHistory.update(list =>
      list.map(item => (item.requestId === requestId ? updater(item) : item)),
    );
  });
}

/** Asks `question` beside `sessionId`; follow-ups reuse the ephemeral child session. */
export async function askSideQuestion(
  target: SideQuestionTarget,
  question: string,
): Promise<void> {
  if (sideQuestionClosing() || sideQuestionCloseRequest()) return;
  const outgoingImages = [...sideQuestionImageAttachments()];
  const outgoingFiles = [...sideQuestionFileAttachments()];
  const outgoingReferences = [...sideQuestionSessionReferences()];
  const { message } = composerMessage(question, outgoingFiles, outgoingReferences);
  const { text, displayText, userMessageMetadata } = message;
  const referenceDraft = sessionReferenceDraft(userMessageMetadata?.composerPresentation);
  if ((!text && outgoingImages.length === 0) || !target.sessionId) return;
  const previous = sideQuestion();
  if (previous?.state === "running") {
    if (!await cancelSideQuestion() || sideQuestion()?.requestId !== previous.requestId
      || sideQuestionClosing() || sideQuestionCloseRequest()) return;
  }

  // Reuse the ephemeral child session when continuing under the same parent session;
  // start a clean thread if the user switched parent sessions.
  const sameParent = sideQuestionParentId() === target.sessionId && previous?.deviceId === target.deviceId && Boolean(sideQuestionChildId());
  const childSessionId = sameParent ? sideQuestionChildId()! : newId("btw_session");
  const targetWorkspace = target.workspaceId
    ? (workspaces().find(ws => ws.id === target.workspaceId) ?? null)
    : null;
  const imageContexts = buildAttachmentContexts(outgoingImages, {
    deviceId: target.deviceId,
    workspace: targetWorkspace,
  });
  const modelId = target.modelId !== undefined ? target.modelId : sideQuestionModelOverride();
  const hasExplicitReasoning = target.hasExplicitReasoning ?? (untracked(sideQuestionReasoningOverride) !== undefined);
  const reasoningPreset = target.hasExplicitReasoning
    ? (target.reasoningPreset ?? null)
    : untracked(sideQuestionReasoningOverride) ?? null;
  const contextWindowOverride =
    target.contextWindowOverride !== undefined
      ? target.contextWindowOverride
      : untracked(() => sideQuestionContextLengthOverride(modelId)) ?? undefined;
  const initialModelSelection =
    modelId && (hasExplicitReasoning || contextWindowOverride !== undefined)
      ? {
          modelId,
          ...(hasExplicitReasoning ? { reasoningPreset } : {}),
          ...(contextWindowOverride !== undefined ? { contextWindowOverride } : {}),
        }
      : undefined;
  const pendingPermission = untracked(sideQuestionPermissionOverride);

  const requestId = newId("btw");
  const entry: SideQuestion = {
    requestId,
    turnId: `btw-turn-${requestId}`,
    childSessionId,
    parentSessionId: target.sessionId,
    deviceId: target.deviceId,
    question: displayText || text,
    workspaceId: target.workspaceId ?? undefined,
    rounds: [],
    startedAt: Date.now(),
    ...(outgoingImages.length > 0 ? { images: outgoingImages } : {}),
    ...(referenceDraft ? { referenceDraft } : {}),
    ...(userMessageMetadata?.composerPresentation ? { composerPresentation: userMessageMetadata.composerPresentation } : {}),
    answer: "",
    state: "running",
  };

  supersededAttempts.clear();
  replayFloor = undefined;
  batch(() => {
    sideQuestionOpen.set(true);
    focusedPane.set(1);
    sideQuestionTarget.set(target);
    sideQuestionParentId.set(target.sessionId);
    sideQuestionChildId.set(childSessionId);
    sideQuestion.set(entry);
    sideQuestionHistory.set(sameParent ? [...sideQuestionHistory(), entry] : [entry]);
    sideQuestionDraft.set("");
    clearSideQuestionAttachments();
    sideQuestionUnsupported.set(false);
    sideQuestionStopError.set("");
  });

  const pending = invokeCommand<{ ok?: boolean }>(
    "btw_ask_stream",
    {
      requestId: entry.requestId,
      sessionId: entry.parentSessionId,
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
      question: text,
      childSessionId: entry.childSessionId,
      childSessionName: oneLine(text || "image"),
      ...(modelId ? { modelId } : {}),
      ...(initialModelSelection ? { initialModelSelection } : {}),
      ...(imageContexts.length > 0 ? { imageContexts } : {}),
      ...(userMessageMetadata ? { userMessageMetadata } : {}),
    },
    fleetActive() && target.deviceId ? { target: target.deviceId } : undefined,
  ).then(() => {
    if (pendingPermission !== undefined && sideQuestionChildId() === entry.childSessionId) {
      sideQuestionPermissionOverride.set(undefined);
      void chooseSessionPermissionMode(pendingPermission, {
        deviceId: target.deviceId,
        sessionId: entry.childSessionId,
        workspaceId: target.workspaceId ?? null,
        workspacePath: target.workspacePath ?? null,
        turnId: entry.turnId,
      });
    }
  }).catch(error => {
    if (sideQuestion()?.requestId !== entry.requestId) return;
    if (isMissingCommand(error, "btw_ask_stream")) sideQuestionUnsupported.set(true);
    const message = error instanceof Error ? error.message : String(error ?? "");
    updateTurnEntry(entry.requestId, item => ({
      ...item,
      state: "failed",
      error: message,
    }));
  }).finally(() => {
    if (admission === pending) admission = undefined;
  });
  admission = pending;
  await pending;
}

export function cancelSideQuestion(): Promise<boolean> {
  if (cancellation) return cancellation;
  const current = sideQuestion();
  if (!current || current.state !== "running") return Promise.resolve(true);
  sideQuestionStopping.set(true);
  sideQuestionStopError.set("");
  const stillRunning = () => sideQuestion()?.requestId === current.requestId && sideQuestion()?.state === "running";
  // The host registers the request id before acknowledging admission. A stop
  // sent sooner can succeed without ever reaching the corresponding turn.
  const stop = async () => {
    await admission;
    if (!stillRunning()) return;
    await invokeCommand<unknown>(
      "btw_cancel",
      { requestId: current.requestId },
      fleetActive() && current.deviceId ? { target: current.deviceId } : undefined,
    );
  };
  cancellation = stop().then(() => {
    if (stillRunning()) updateTurnEntry(current.requestId, item => ({ ...item, state: "cancelled" }));
    return true;
  }, error => {
    if (!stillRunning()) return true;
    sideQuestionStopError.set(error instanceof Error ? error.message : String(error));
    return false;
  }).finally(() => {
    cancellation = undefined;
    sideQuestionStopping.set(false);
    if (sideQuestion()?.requestId === current.requestId && !stillRunning()) void refreshSideQuestionTranscript();
  });
  return cancellation;
}

function matches(payload: unknown, origin: string): SideQuestion | null {
  const current = sideQuestion();
  if (!current || !payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const sessionId = record.sessionId ?? record.session_id;
  if (sessionId !== current.childSessionId) return null;
  if (fleetActive() && current.deviceId && origin !== current.deviceId) return null;
  const turnId = record.turnId ?? record.turn_id;
  if (current.turnId && turnId && turnId !== current.turnId) return null;
  return current;
}

const supersededAttempts = new Set<string>();
let replayFloor: RuntimeReplayFloor | undefined;
let refreshRequested = false;
let pendingRead: { childId: string; events: Array<{ event: string; payload: Record<string, unknown> }> } | null = null;

function applyEvent(entry: SideQuestion, event: string, payload: Record<string, unknown>, startTime?: StepStartTime): SideQuestion {
  const turnId = payload.turnId ?? payload.turn_id;
  const diagnostic = payload.diagnostic as Record<string, unknown> | undefined;
  if (event === "agentic://model-round-attempt-superseded") {
    const attempt = diagnostic?.attemptId ?? diagnostic?.attempt_id;
    if (typeof attempt === "string") supersededAttempts.add(attempt);
  }
  const rounds = reduceSideQuestionRounds(entry.rounds, event, payload, supersededAttempts, startTime);
  const state: SideQuestionState = event === "agentic://dialog-turn-completed" ? "done"
    : event === "agentic://dialog-turn-failed" ? "failed"
    : event === "agentic://dialog-turn-cancelled" || event === "agentic://dialog-turn-interrupted" ? "cancelled"
    : entry.state;
  return { ...entry, rounds, state,
    ...(typeof turnId === "string" && !entry.turnId ? { turnId } : {}),
    ...(typeof payload.error === "string" ? { error: payload.error } : {}),
    answer: rounds.map(round => round.text).join("") };
}

/** Reads authoritative settled turns and replays a running journal after a gap. */
export async function refreshSideQuestionTranscript(): Promise<void> {
  const current = sideQuestion();
  if (!current?.workspaceId) return;
  if (pendingRead?.childId === current.childSessionId) {
    refreshRequested = true;
    return;
  }
  const read = { childId: current.childSessionId, events: [] as Array<{ event: string; payload: Record<string, unknown> }> };
  pendingRead = read;
  const usageKey = sessionKey(current.childSessionId, current.deviceId);
  const usageAtStart = untracked(() => contextUsage()[usageKey]);
  try {
    const view = await invokeCommand<SessionTranscriptView>("get_session_transcript_view", {
      session_id: current.childSessionId,
      workspace_id: current.workspaceId,
      limit: Math.max(1, sideQuestionHistory().length),
      tool_detail: "summary",
    }, fleetActive() && current.deviceId ? { target: current.deviceId } : undefined);
    if (sideQuestionChildId() !== current.childSessionId || sideQuestion()?.deviceId !== current.deviceId) return;
    restoreContextUsage(usageKey, view.contextUsage, usageAtStart);
    noteTranscriptSource(view.turns, { sessionId: current.childSessionId, workspaceId: current.workspaceId, deviceId: current.deviceId });
    batch(() => {
      for (const turn of view.turns ?? []) {
        if (!turn.settled) continue;
        const entry = sideQuestionHistory().find(item => (item.turnId ?? `btw-turn-${item.requestId}`) === turn.turnId);
        if (!entry) continue;
        updateTurnEntry(entry.requestId, item => ({ ...item, transcript: turn,
          answer: turn.items.filter(part => part.kind === "text").map(part => part.text).join(""),
          state: turn.status === "failed" ? "failed" : turn.status === "cancelled" ? "cancelled" : "done",
          ...(turn.error ? { error: turn.error } : {}) }));
      }
      const snapshot = view.runningTurn;
      const active = sideQuestion();
      if (snapshot?.activeTurnId && active?.requestId === current.requestId && active.state === "running" &&
          (!active.turnId || active.turnId === snapshot.activeTurnId)) {
        supersededAttempts.clear();
        let restored: SideQuestion = { ...active, rounds: [], answer: "", turnId: snapshot.activeTurnId };
        const startTime = replayStepStartTime(active.rounds);
        for (const event of snapshot.events ?? []) {
          if (event.payload && typeof event.payload === "object") restored = applyEvent(restored, event.eventName, event.payload as Record<string, unknown>, startTime);
        }
        replayFloor = { streamId: snapshot.streamId, cursor: snapshot.cursor };
        for (const event of read.events) {
          const admitted = admitRuntimeEvent(event.event, event.payload, replayFloor);
          if (admitted) restored = applyEvent(restored, event.event, admitted as Record<string, unknown>, startTime);
        }
        updateTurnEntry(active.requestId, () => restored);
      }
    });
  } catch (error) {
    // Keep already received work if a disconnected or older host cannot answer.
    console.warn(`Side question transcript could not be read: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (pendingRead === read) {
      pendingRead = null;
      if (refreshRequested) {
        refreshRequested = false;
        void refreshSideQuestionTranscript();
      }
    }
  }
}

let subscribed = false;

/** Follows all ordinary agent events for the ephemeral child, scoped by device and turn. */
export function subscribeSideQuestionEvents(): void {
  if (subscribed) return;
  subscribed = true;
  for (const event of SIDE_QUESTION_EVENTS) {
    listenEvent<Record<string, unknown>>(event, (payload, meta) => {
      const current = matches(payload, meta.origin);
      if (!current) return;
      if (current.state !== "running") {
        if (["agentic://dialog-turn-completed", "agentic://dialog-turn-cancelled", "agentic://dialog-turn-interrupted", "agentic://dialog-turn-failed"].includes(event)) {
          void refreshSideQuestionTranscript();
        }
        return;
      }
      const admitted = admitRuntimeEvent(event, payload, replayFloor) as Record<string, unknown> | null;
      if (!admitted) return;
      if (pendingRead?.childId === current.childSessionId) pendingRead.events.push({ event, payload: admitted });
      updateTurnEntry(current.requestId, item => applyEvent(item, event, admitted));
      if (sideQuestion()?.state !== "running") void refreshSideQuestionTranscript();
    });
  }
  listenEvent<Record<string, unknown>>("agentic://session-history-changed", (payload, meta) => {
    if (matches(payload, meta.origin)) void refreshSideQuestionTranscript();
  });
}

/** Release the temporary pane after saving or resetting the UI. */
export function resetSideQuestion(): void {
  batch(() => {
    resetSideQuestionThread();
    sideQuestionTarget.set(null);
    sideQuestionOpen.set(false);
    sideQuestionCloseRequest.set(null);
    if (!untracked(splitPaneOpen)) focusedPane.set(0);
  });
}

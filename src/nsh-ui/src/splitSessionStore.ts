import { applySteeringReceipt, dismissSteeringBubble, reconcileSteeringBubbles, showSteeringBubble } from "./steeringBubbles";
import { midTurnSendPolicy } from "./sendPolicyStore";
import {
  beginExternalContinuation,
  externalSubmissionId,
  promoteSecondaryExternalHistory,
  secondaryExternalHistory,
  swapExternalHistory,
} from "./externalSessionHistory";
import { transferComposerDraft } from "./composerDraftStore";
import { clearAcceptedHandoff, handoffBlockReason, handoffMetadata } from "./acpHandoff";
// Independent state and operations for the secondary split session pane (Pane 1).
//
// Pane 1 releases its loaded transcript and streaming state on close or switch.
// Drafts are shared with the primary composer and follow their session.

import { batch, computed, signal, untracked } from "nsh";
import {
  type BlankSessionPreference,
  createSession,
  getSessionTranscriptView,
  startDialogTurn,
  submitUserMessage,
  type ExternalCommandSubmission,
  type SubmitUserMessageResult,
  type TranscriptTurnView,
  type WorkspaceRecord,
} from "./api";
import {
  buildAttachmentContexts,
  composerMessage,
  boardTurnMetadata,
  type FileAttachment,
  type ImageAttachment,
} from "./attachmentStore";
import { backendConnection, fleetActive, invokeCommand } from "./bridge";
import { secondaryComposerDraft, stageComposerChange } from "./composerDraftStore";
import { requestSideQuestionClose, sideQuestionOpen } from "./btwStore";
import { fleetDeviceById, fleetSessionRow, fleetWorkspaceByKey } from "./fleetStore";
import { isCommandUnavailable } from "./hostCommands";
import { tr } from "./i18n";
import { noteTranscriptSource } from "./toolDetailStore";
import { createTranscriptWindow } from "./transcript/windowStore";
import { reconcilePlanBuildTurns } from "./planBuildStore";
import { clearPermissionsForSession } from "./permissionStore";
import { clearPromptSuggestion, hydratePromptSuggestionFromTranscript } from "./promptSuggestionStore";
import { markSessionSeen, markSessionSeenIfViewing } from "./sessionStatusStore";
import { mergeSessionReferences, sessionReferenceKey, type SessionReferenceCandidate, type SessionReferenceDraft } from "./sessionReferences";
import { ensureRemoteConnected } from "./sshRemoteStore";
import {
  activeSessionDevice,
  activeSessionId,
  activeSessionKey,
  activeWorkspaceId,
  activeWorkspaceKey,
  auxOwnerPane,
  auxPaneOpen,
  agentTypeOf,
  beginTranscriptMetadataRead,
  bindAcpTurnAgent,
  chosenAgentType,
  clearSecondaryStreamedText,
  createClientTurnId,
  deviceContext,
  deviceOfSession,
  focusPane,
  focusedPane,
  isSessionArchived,
  refreshCreatedSessionRow,
  refreshSessionsSilently,
  notifySecondaryRunningTurn,
  notifySecondarySessionSwitch,
  notifySessionCreated,
  registerSecondaryPaneBridge,
  rememberSubagentSession,
  rememberWorkspaceSessionSummaries,
  replacePrimaryPaneFromTransfer,
  runningTurns,
  runStep,
  secondarySessionDevice,
  secondarySessionId,
  secondarySessionKey,
  secondaryWorkspaceId,
  SESSION_SPLIT_DEFAULT_RATIO,
  sessionKey,
  sessionLastActivityMs,
  sessionSummaryOnDevice,
  sessions,
  setSessionSplitRatio,
  splitPaneOpen,
  workspaceDirectoryUnavailable,
  workspaces,
  type PaneTranscriptSnapshot,
  type PendingTurnState,
  type SplitPaneTransferEvent,
} from "./state";
import { clearQuestionsForSession, loadQuestionMailbox } from "./userQuestionStore";

function resolveSecondaryWorkspaceId(sessionId: string, deviceId: string): string | null {
  const explicit = untracked(secondaryWorkspaceId);
  if (explicit) return explicit;
  const row = sessionSummaryOnDevice(sessionId, deviceId);
  if (row?.workspaceId) return row.workspaceId;
  if (fleetActive()) {
    const fleetRow = fleetSessionRow(deviceId, sessionId);
    if (fleetRow?.workspaceId) return fleetRow.workspaceId;
  }
  return untracked(activeWorkspaceId);
}

const secondaryTranscriptWindow = createTranscriptWindow({
  getSessionKey: () => secondarySessionKey(),
  getSessionId: () => secondarySessionId(),
  getDeviceId: () => secondarySessionDevice(),
  isActive: () => untracked(splitPaneOpen),
  resolveWorkspaceId: resolveSecondaryWorkspaceId,
  hasActiveTurn: (sessionId, key) => {
    if (untracked(runningTurns)[key]) return true;
    const pending = untracked(secondaryPendingTurnState);
    return Boolean(pending && matchesSecondaryPending(pending, sessionId, key));
  },
  fetchView: ({ sessionId, workspaceId, deviceId, limit, cursor, beforeTurnIndex, refreshExternalHistory }) =>
    getSessionTranscriptView(sessionId, workspaceId, limit, cursor, beforeTurnIndex, {
      ...(secondaryRouteOptions(deviceId) ?? {}),
      refreshExternalHistory,
    }),
  runTailStep: (step, options) =>
    runStep(step, options?.silent ? { trackBusy: false, clearError: false } : undefined),
  isMissingTranscriptCommand: error => isCommandUnavailable(error, "get_session_transcript_view"),
  outdatedHostMessage: () => tr("sessions.transcriptHostOutdated"),
  onTurnsReceived: (turns, meta) => {
    noteTranscriptSource(turns, meta);
    if (!meta.isBeforePage) {
      reconcilePlanBuildTurns(sessionKey(meta.sessionId, meta.deviceId), turns);
    }
  },
  beginMetadataRead: beginTranscriptMetadataRead,
  onTailCommit: ({ sessionId, key, deviceId, view, turns, customOnCommit }) => {
    reconcileSteeringBubbles(key, turns);
    if (view.isSubagent) rememberSubagentSession(key);
    secondaryExternalHistory.update(key, view.externalHistory);
    if (customOnCommit) {
      customOnCommit(turns);
    } else {
      reconcileSecondaryPendingWithPersisted(sessionId, turns, key);
    }
    hydratePromptSuggestionFromTranscript(
      sessionId,
      view.runningTurn?.activeTurnId ? null : view.promptSuggestion,
      turns[turns.length - 1],
      deviceId,
    );
  },
  afterTailCommit: ({ sessionId, key, deviceId, view }) => {
    if (view.runningTurn?.activeTurnId) {
      notifySecondaryRunningTurn(sessionId, deviceId, view.runningTurn);
    } else {
      const staleTurn = runningTurns()[key];
      const pending = secondaryPendingTurnState();
      const optimisticStart =
        pending &&
        matchesSecondaryPending(pending, sessionId, key) &&
        (!pending.turnId || pending.turnId === staleTurn);
      if (staleTurn && !optimisticStart) {
        runningTurns.update(current => {
          if (current[key] !== staleTurn) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      }
    }
  },
});

export const secondaryTurns = secondaryTranscriptWindow.turns;
export const secondaryTurnsLoading = secondaryTranscriptWindow.loading;
export const secondaryLoadingEarlierTurns = secondaryTranscriptWindow.loadingEarlier;
export const secondaryTranscriptNotice = secondaryTranscriptWindow.notice;
export const secondaryTurnError = signal("");
export const secondarySendNotice = signal("");
export const secondaryPendingTurnState = signal<PendingTurnState | null>(null);
export const secondaryComposerText = secondaryComposerDraft.text;
export const secondaryImageAttachments = secondaryComposerDraft.images;
export const secondaryFileAttachments = secondaryComposerDraft.files;
export const secondarySessionReferences = secondaryComposerDraft.references;

export function registerSecondaryAutoBackfillGuard(guard: (() => boolean) | null): void {
  secondaryTranscriptWindow.setAutoBackfillGuard(guard);
}

export function resumeSecondaryAutoBackfill(options?: { onlyIfPaused?: boolean }): void {
  secondaryTranscriptWindow.resumeAutoBackfillIfNeeded(options);
}

export function canLoadSecondaryEarlierTurnsNow(options?: { force?: boolean }): boolean {
  return secondaryTranscriptWindow.canLoadEarlierNow(options);
}

function secondaryRouteOptions(deviceId?: string): { target: string } | undefined {
  const device = deviceId ?? secondarySessionDevice();
  return fleetActive() && device ? { target: device } : undefined;
}

export const secondaryRunningTurnId = computed<string | null>(() => {
  const key = secondarySessionKey();
  return key ? (runningTurns()[key] ?? null) : null;
});

export const secondarySessionSummary = computed(() => {
  return sessionSummaryOnDevice(secondarySessionId(), secondarySessionDevice());
});

export const secondaryWorkspaceRecord = computed<WorkspaceRecord | null>(() => {
  const wsId = secondaryWorkspaceId();
  if (!wsId) return null;
  if (fleetActive()) {
    const dev = secondarySessionDevice() || deviceContext();
    const row = fleetWorkspaceByKey({ deviceId: dev, workspaceId: wsId });
    if (row) {
      return {
        id: row.workspaceId,
        deviceId: dev,
        name: row.name,
        rootPath: row.rootPath,
        workspaceKind: row.kind === "remote_ssh" ? "remote" : row.kind,
        ...(row.sshHost ? { sshHost: row.sshHost } : {}),
        ...(row.connectionId ? { connectionId: row.connectionId } : {}),
        ...(row.connectionName ? { connectionName: row.connectionName } : {}),
      };
    }
    const current = activeWorkspaceKey();
    if (current?.deviceId !== dev || current.workspaceId !== wsId) return null;
  }
  return workspaces().find(item => item.id === wsId) ?? null;
});

export const secondaryWorkspaceName = computed<string>(() => {
  const ws = secondaryWorkspaceRecord();
  if (ws?.name) return ws.name;
  const root = ws?.rootPath ?? "";
  if (root) {
    const parts = root.split(/[\\/]/).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1]!;
  }
  return "";
});

export const secondaryWorkspaceRoot = computed<string>(() => secondaryWorkspaceRecord()?.rootPath ?? "");

export const secondarySessionTitle = computed<string>(() => {
  const id = secondarySessionId();
  if (!id) return tr("sessions.splitPickTitle");
  const local = secondarySessionSummary();
  if (local?.sessionName?.trim()) return local.sessionName.trim();
  const fleetRow = fleetSessionRow(secondarySessionDevice(), id);
  if (fleetRow?.title?.trim()) return fleetRow.title.trim();
  return id;
});

export const secondaryHasEarlierTurns = computed<boolean>(
  () => secondaryTranscriptWindow.hasEarlier(),
);

export function removeSecondaryImageAttachment(id: string): void {
  secondaryImageAttachments.update(current => current.filter(item => item.id !== id));
}

export function addSecondaryFileAttachment(item: FileAttachment): void {
  secondaryFileAttachments.update(current => {
    const exists = current.some(existing => existing.path === item.path);
    return exists ? current : [...current, item];
  });
}

export function removeSecondaryFileAttachment(id: string): void {
  secondaryFileAttachments.update(current => current.filter(item => item.id !== id));
}

export function addSecondarySessionReference(reference: SessionReferenceCandidate): void {
  secondarySessionReferences.update(current => mergeSessionReferences(current, [reference]));
}

export function removeSecondarySessionReference(key: string): void {
  secondarySessionReferences.update(current => current.filter(reference => sessionReferenceKey(reference) !== key));
}

function matchesSecondaryPending(pending: PendingTurnState, sessionId: string, key?: string): boolean {
  const targetKey = key ?? secondarySessionKey() ?? sessionKey(sessionId);
  if (pending.sessionKey) return pending.sessionKey === targetKey;
  return pending.sessionId === sessionId;
}

export function setSecondaryPendingTurn(
  sessionId: string,
  userText: string,
  turnId?: string,
  images?: ImageAttachment[],
  referenceDraft?: SessionReferenceDraft,
  agentType?: string,
): void {
  const trimmed = userText.trim();
  if (!sessionId || (!trimmed && !(images && images.length > 0) && !(referenceDraft && referenceDraft.references.length > 0))) {
    return;
  }
  const key = secondarySessionKey() ?? sessionKey(sessionId, secondarySessionDevice());
  secondaryPendingTurnState.set({
    sessionId,
    ...(agentType ? { agentType } : {}),
    sessionKey: key,
    submissionId: turnId || createClientTurnId(),
    ...(turnId ? { turnId } : {}),
    userText: trimmed,
    ...(images && images.length > 0 ? { images: [...images] } : {}),
    ...(referenceDraft && referenceDraft.references.length > 0 ? { referenceDraft } : {}),
    createdAt: Date.now(),
  });
}

export function bindSecondaryPendingTurnId(
  sessionId: string,
  turnId: string,
  userText?: string,
  images?: ImageAttachment[],
): void {
  const current = secondaryPendingTurnState();
  const key = secondarySessionKey() ?? sessionKey(sessionId, secondarySessionDevice());
  const trimmedIncoming = userText?.trim() ?? "";
  if (current && matchesSecondaryPending(current, sessionId, key)) {
    const mergedImages =
      current.images && current.images.length > 0
        ? current.images
        : images && images.length > 0
          ? [...images]
          : undefined;
    const sameOrUnbound = !current.turnId || current.turnId === turnId;
    const nextUserText = sameOrUnbound
      ? current.userText || trimmedIncoming
      : trimmedIncoming || current.userText;
    secondaryPendingTurnState.set({
      ...current,
      sessionKey: current.sessionKey ?? key,
      turnId,
      userText: nextUserText,
      ...(mergedImages ? { images: mergedImages } : {}),
    });
    return;
  }
  if (trimmedIncoming || (images && images.length > 0)) {
    setSecondaryPendingTurn(sessionId, trimmedIncoming, turnId, images);
  }
}

export function clearSecondaryPendingTurn(sessionId?: string, key?: string, expectedTurnId?: string): void {
  const current = secondaryPendingTurnState();
  if (!current) return;
  if (sessionId && !matchesSecondaryPending(current, sessionId, key)) return;
  if (expectedTurnId !== undefined) {
    if (!current.turnId || current.turnId !== expectedTurnId) return;
  }
  secondaryPendingTurnState.set(null);
}

function reconcileSecondaryPendingWithPersisted(
  sessionId: string,
  turns: TranscriptTurnView[],
  key: string,
): void {
  const pending = secondaryPendingTurnState();
  if (!pending || !matchesSecondaryPending(pending, sessionId, key) || !pending.turnId) return;
  const matched = turns.find(turn => turn.turnId === pending.turnId);
  if (matched && matched.settled !== false) {
    clearSecondaryPendingTurn(sessionId, key, pending.turnId);
  }
}

function resetSecondaryRuntimeState(): void {
  secondaryExternalHistory.clear();
  secondaryTranscriptWindow.reset();
  secondaryTurnError.set("");
  secondarySendNotice.set("");
  secondaryPendingTurnState.set(null);
}

/** Picks the best default second session when opening split view without a target. */
function pickDefaultSecondarySession(): { sessionId: string; deviceId: string; workspaceId: string } | null {
  const primaryKey = activeSessionKey();
  const activeWs = activeWorkspaceId() ?? "";
  const activeDev = fleetActive() ? deviceContext() : "";

  for (const row of sessions()) {
    if (isSessionArchived(row)) continue;
    const rowDev = fleetActive() ? (row.deviceId ?? activeDev) : "";
    if (`${rowDev}/${row.sessionId}` === primaryKey) continue;
    return {
      sessionId: row.sessionId,
      deviceId: rowDev,
      workspaceId: row.workspaceId || activeWs,
    };
  }

  if (fleetActive()) {
    const device = fleetDeviceById(activeDev);
    for (const ws of device?.workspaces ?? []) {
      for (const row of ws.sessions) {
        if (`${row.deviceId}/${row.sessionId}` === primaryKey) continue;
        return {
          sessionId: row.sessionId,
          deviceId: row.deviceId,
          workspaceId: row.workspaceId || ws.workspaceId,
        };
      }
    }
  }
  return null;
}

/**
 * Selects a session into the secondary split pane (Pane 1). Opens split view if
 * closed. If the session is already open in Pane 0, focuses Pane 0 instead of
 * duplicating the same session in both panes.
 */
export function selectSecondarySession(
  sessionId: string,
  deviceId?: string,
  workspaceId?: string | null,
  options?: { freshlyCreated?: boolean; autoSelected?: boolean },
): void {
  const device = fleetActive() ? (deviceId ?? deviceOfSession(sessionId)) : "";
  const nextKey = `${device}/${sessionId}`;
  const freshlyCreated = options?.freshlyCreated === true;

  if (activeSessionKey() === nextKey) {
    focusPane(0);
    return;
  }
  if (sideQuestionOpen()) {
    requestSideQuestionClose(() => selectSecondarySession(sessionId, deviceId, workspaceId, options), "replace");
    return;
  }

  const prevId = secondarySessionId();
  const prevKey = secondarySessionKey();
  const row = sessionSummaryOnDevice(sessionId, device);
  const fleetRow = fleetActive() ? fleetSessionRow(device, sessionId) : null;
  const resolvedWs =
    workspaceId ||
    row?.workspaceId ||
    fleetRow?.workspaceId ||
    activeWorkspaceId() ||
    null;

  const openingSplit = !untracked(splitPaneOpen);
  batch(() => {
    if (openingSplit) setSessionSplitRatio(SESSION_SPLIT_DEFAULT_RATIO);
    splitPaneOpen.set(true);
    focusedPane.set(1);
    if (prevKey !== nextKey) {
      notifySecondarySessionSwitch("leave", prevId, prevKey);
      resetSecondaryRuntimeState();
      secondarySessionDevice.set(device);
      secondaryWorkspaceId.set(resolvedWs);
      secondarySessionId.set(sessionId);
      secondaryTurnsLoading.set(!freshlyCreated);
      notifySecondarySessionSwitch("enter", sessionId, nextKey);
    } else if (resolvedWs && secondaryWorkspaceId() !== resolvedWs) {
      secondaryWorkspaceId.set(resolvedWs);
    }
  });

  const secondaryWs = secondaryWorkspaceRecord();
  if (secondaryWs) void ensureRemoteConnected(secondaryWs);
  if (freshlyCreated) return;
  const seenActivity = sessionLastActivityMs(row) ?? fleetRow?.lastActivityMs;
  if (options?.autoSelected) {
    markSessionSeenIfViewing(sessionId, seenActivity, device, resolvedWs ?? undefined);
  } else {
    markSessionSeen(sessionId, seenActivity, device, resolvedWs ?? undefined);
  }
  const currentCursor = secondaryTranscriptWindow.getCursor();
  const sameSessionWithHistory =
    prevKey === nextKey &&
    Boolean(currentCursor && currentCursor.sessionKey === nextKey) &&
    untracked(secondaryTurns).length > 0;
  const needsExternalRefresh =
    !sameSessionWithHistory ||
    secondaryExternalHistory.history()?.kind === "source" ||
    row?.customMetadata?.externalHistoryMode === "follow" ||
    Boolean(fleetRow?.importedSource && secondaryExternalHistory.history()?.kind !== "branch");
  void loadSecondaryTurns(sessionId, {
    silent: true,
    ...(resolvedWs ? { workspaceId: resolvedWs } : {}),
    ...(needsExternalRefresh ? { refreshExternalHistory: true } : {}),
  });
  void loadQuestionMailbox(sessionId, device);
}

/**
 * Opens dual-session split view. When `target.sessionId` is omitted, opens the
 * next available non-archived session in Pane 1 (or the inline split session
 * picker if no second session exists yet).
 */
export function openSplitPane(target?: {
  sessionId?: string | null;
  deviceId?: string;
  workspaceId?: string | null;
}): void {
  if (target?.sessionId) {
    const dev = fleetActive() ? (target.deviceId ?? deviceOfSession(target.sessionId)) : "";
    if (`${dev}/${target.sessionId}` !== activeSessionKey()) {
      selectSecondarySession(target.sessionId, dev, target.workspaceId);
      return;
    }
  }
  if (splitPaneOpen() && secondarySessionId()) {
    focusPane(1);
    return;
  }
  const candidate = pickDefaultSecondarySession();
  if (candidate) {
    selectSecondarySession(candidate.sessionId, candidate.deviceId, candidate.workspaceId, { autoSelected: true });
    return;
  }
  if (sideQuestionOpen()) {
    requestSideQuestionClose(() => openSplitPane(target), "replace");
    return;
  }
  const openingSplit = !untracked(splitPaneOpen);
  batch(() => {
    if (openingSplit) setSessionSplitRatio(SESSION_SPLIT_DEFAULT_RATIO);
    splitPaneOpen.set(true);
    focusedPane.set(1);
    resetSecondaryRuntimeState();
    secondarySessionDevice.set(fleetActive() ? deviceContext() : "");
    secondaryWorkspaceId.set(activeWorkspaceId());
    secondarySessionId.set(null);
  });
}

/**
 * Closes either Pane 0 or Pane 1 and immediately releases secondary state from
 * memory. Closing Pane 0 while Pane 1 holds a session promotes Pane 1 into the
 * primary pane in place so the user keeps their loaded conversation without reloading.
 */
export function closeSplitPane(paneToClose: 0 | 1 = 1): void {
  if (!splitPaneOpen()) return;
  const secId = untracked(secondarySessionId);
  const secDev = untracked(secondarySessionDevice);
  const secWs =
    untracked(secondaryWorkspaceId) ||
    (secId && fleetActive() ? fleetSessionRow(secDev, secId)?.workspaceId : undefined) ||
    untracked(activeWorkspaceId) ||
    null;
  const secKey = untracked(secondarySessionKey);

  if (paneToClose === 0 && secId && !(secWs && workspaceDirectoryUnavailable(secWs, secDev))) {
    const secWindow = secondaryTranscriptWindow.snapshot();
    const incomingForPrimary: PaneTranscriptSnapshot = {
      sessionId: secId,
      deviceId: secDev,
      workspaceId: secWs,
      turns: secWindow.turns,
      turnsLoading: secWindow.turnsLoading,
      cursor: secWindow.cursor,
      hasEarlier: secWindow.hasEarlier,
      transcriptNotice: secWindow.transcriptNotice,
      turnError: untracked(secondaryTurnError),
      sendNotice: untracked(secondarySendNotice),
      pendingTurn: untracked(secondaryPendingTurnState),
    };
    const transfer: SplitPaneTransferEvent = {
      kind: "promote",
      previousPrimaryId: untracked(activeSessionId),
      previousPrimaryKey: untracked(activeSessionKey),
      previousSecondaryId: secId,
      previousSecondaryKey: secKey,
    };
    replacePrimaryPaneFromTransfer(incomingForPrimary, transfer, {
      stashLeavingPrimaryTail: true,
      applySecondary: () => {
        promoteSecondaryExternalHistory();
        splitPaneOpen.set(false);
        setSessionSplitRatio(SESSION_SPLIT_DEFAULT_RATIO);
        focusedPane.set(0);
        auxOwnerPane.set(0);
        secondarySessionId.set(null);
        secondarySessionDevice.set("");
        secondaryWorkspaceId.set(null);
        resetSecondaryRuntimeState();
      },
    });
    return;
  }

  batch(() => {
    notifySecondarySessionSwitch("close", secId, secKey);
    splitPaneOpen.set(false);
    setSessionSplitRatio(SESSION_SPLIT_DEFAULT_RATIO);
    focusedPane.set(0);
    auxOwnerPane.set(0);
    secondarySessionId.set(null);
    secondarySessionDevice.set("");
    secondaryWorkspaceId.set(null);
    resetSecondaryRuntimeState();
  });
}

/** Swaps the sessions displayed in Pane 0 and Pane 1 in place without reloading. */
export function swapSplitPanes(): void {
  if (!splitPaneOpen()) return;
  const pId = untracked(activeSessionId);
  const pKey = untracked(activeSessionKey);
  const sId = untracked(secondarySessionId);
  const sDev = untracked(secondarySessionDevice);
  const sKey = untracked(secondarySessionKey);
  const sWs =
    untracked(secondaryWorkspaceId) ||
    (sId && fleetActive() ? fleetSessionRow(sDev, sId)?.workspaceId : undefined) ||
    untracked(activeWorkspaceId) ||
    null;
  if (!pId || !sId) return;
  if (sWs && workspaceDirectoryUnavailable(sWs, sDev)) return;

  const secWindow = secondaryTranscriptWindow.snapshot();
  const incomingForPrimary: PaneTranscriptSnapshot = {
    sessionId: sId,
    deviceId: sDev,
    workspaceId: sWs,
    turns: secWindow.turns,
    turnsLoading: secWindow.turnsLoading,
    cursor: secWindow.cursor,
    hasEarlier: secWindow.hasEarlier,
    transcriptNotice: secWindow.transcriptNotice,
    turnError: untracked(secondaryTurnError),
    sendNotice: untracked(secondarySendNotice),
    pendingTurn: untracked(secondaryPendingTurnState),
  };

  const transfer: SplitPaneTransferEvent = {
    kind: "swap",
    previousPrimaryId: pId,
    previousPrimaryKey: pKey,
    previousSecondaryId: sId,
    previousSecondaryKey: sKey,
  };

  const { previousPrimary } = replacePrimaryPaneFromTransfer(incomingForPrimary, transfer, {
    applySecondary: prev => {
      swapExternalHistory();
      if (untracked(auxPaneOpen)) {
        auxOwnerPane.update(owner => (owner === 1 ? 0 : 1));
      }
      secondarySessionDevice.set(prev.deviceId);
      secondaryWorkspaceId.set(prev.workspaceId);
      secondarySessionId.set(prev.sessionId);
      secondaryTranscriptWindow.restore({
        turns: prev.turns,
        turnsLoading: prev.turnsLoading,
        cursor: prev.cursor,
        hasEarlier: prev.hasEarlier,
        transcriptNotice: prev.transcriptNotice,
      });
      secondaryTurnError.set(prev.turnError);
      secondarySendNotice.set(prev.sendNotice);
      secondaryPendingTurnState.set(prev.pendingTurn);
      focusedPane.set(untracked(focusedPane) === 0 ? 1 : 0);
    },
  });

  if (previousPrimary.sessionId) {
    if (previousPrimary.turnsLoading) {
      void loadSecondaryTurns(previousPrimary.sessionId, { silent: true, refreshExternalHistory: true });
    } else {
      secondaryTranscriptWindow.resumeAutoBackfillIfNeeded();
    }
  }
}

/** Clears Pane 1's session (falling back to the split picker) if it was deleted/archived. */
export function clearSecondarySession(): void {
  const prevId = secondarySessionId();
  const prevKey = secondarySessionKey();
  batch(() => {
    notifySecondarySessionSwitch("leave", prevId, prevKey);
    secondarySessionId.set(null);
    resetSecondaryRuntimeState();
  });
}

export async function loadSecondaryTurns(
  sessionId: string,
  options?: { silent?: boolean; refreshExternalHistory?: boolean; workspaceId?: string; onCommit?: (loaded: TranscriptTurnView[]) => void },
): Promise<TranscriptTurnView[] | null> {
  return secondaryTranscriptWindow.loadTail(sessionId, options);
}

export async function loadSecondaryEarlierTurns(options?: { force?: boolean }): Promise<void> {
  await secondaryTranscriptWindow.loadEarlier(options);
}

export async function sendSecondaryTurn(
  text: string,
  sendDuringTurn?: "immediate" | "queue",
  options?: { attachments?: ImageAttachment[]; references?: SessionReferenceCandidate[]; turnId?: string; externalCommand?: ExternalCommandSubmission; useAcpHandoff?: boolean },
): Promise<SubmitUserMessageResult["outcome"] | null> {
  const sessionId = secondarySessionId();
  const origin = secondarySessionKey();
  if (!sessionId || !origin) return null;
  const target = secondaryComposerDraft.capture();
  const draft = target.read();
  const retry = options?.attachments !== undefined || options?.references !== undefined;
  const external = options?.externalCommand;
  const outgoingImages = options?.attachments ?? draft.images;
  const outgoingFiles = retry ? [] : draft.files;
  const fromComposer = !retry && draft.text === (external?.invocation ?? text);
  if (external && !fromComposer) return null;
  const references = options?.references ?? (fromComposer ? draft.references : []);
  const { message, displayBody } = composerMessage(text, outgoingFiles, references, external?.invocation);
  if (!message.text && outgoingImages.length === 0) return null;

  const device = secondarySessionDevice();
  const owner = agentTypeOf(sessionId, device);
  const route = secondaryRouteOptions(device);
  const workspaceId = secondaryWorkspaceId() || undefined;
  const attachments = buildAttachmentContexts(outgoingImages, { deviceId: device, workspace: secondaryWorkspaceRecord() });
  const running = Boolean(secondaryRunningTurnId());
  if (external?.execution && (running || secondaryPendingTurnState())) {
    secondarySendNotice.set(tr("chat.externalSlash.freshBusy"));
    return null;
  }
  if (external?.execution && (outgoingImages.length || outgoingFiles.length || references.length)) {
    secondarySendNotice.set(tr("chat.externalSlash.freshContext"));
    return null;
  }

  const history = secondaryExternalHistory.history();
  const source = history?.kind === "source" ? history : null;
  const handoff = options?.useAcpHandoff ? draft.acpHandoff : undefined;
  if (handoff) {
    const reason = handoffBlockReason(handoff, sessionId, device, workspaceId, owner,
      Boolean(secondaryPendingTurnState() || running || source || external?.execution));
    if (reason) {
      secondarySendNotice.set(reason);
      return null;
    }
  }
  const agentType = handoff ? "acp:" + handoff.toClientId : owner;
  if (source && (!source.viewedTurnId || external)) {
    secondaryTurnError.set(tr("sessions.externalHistoryOpenBeforeSend"));
    return null;
  }
  const continueFromTurnId = source?.viewedTurnId;
  const finishContinuation = continueFromTurnId ? beginExternalContinuation(origin) : undefined;
  if (finishContinuation === null) return null;
  const clientTurnId = continueFromTurnId ? externalSubmissionId(draft, continueFromTurnId, createClientTurnId) : !external?.execution ? (options?.turnId || createClientTurnId()) : options?.turnId;
  const pendingRefDraft = message.userMessageMetadata && references.length
    ? { text: displayBody, references }
    : undefined;
  const followup = running && !source && !references.length && clientTurnId
    ? { sessionKey: origin, turnId: clientTurnId, text: message.displayText, images: outgoingImages, createdAt: Date.now() }
    : null;
  const previewSteering = followup && (sendDuringTurn ?? midTurnSendPolicy(device || undefined)) === "immediate";
  let restoreDraft = () => {};
  batch(() => {
    secondaryTurnError.set("");
    secondarySendNotice.set("");
    clearPromptSuggestion(sessionId, device);
    restoreDraft = stageComposerChange(target, {
      ...(fromComposer ? { text: "", references: [] } : {}),
      ...(!retry && draft.images.length ? { images: [] } : {}),
      ...(!retry && draft.files.length ? { files: [] } : {}),
    });
    if (previewSteering) showSteeringBubble(followup);
    if (!running && !source) {
      setSecondaryPendingTurn(sessionId, message.displayText, clientTurnId, outgoingImages, pendingRefDraft, agentType);
    }
  });

  let outcome: SubmitUserMessageResult["outcome"] | null = null;
  await runStep(async () => {
    try {
      if (external?.execution) {
        const result = await startDialogTurn({
          sessionId,
          userInput: message.text,
          originalUserInput: message.displayText,
          agentType,
          ...(workspaceId ? { workspaceId } : {}),
          execution: external.execution,
        }, route);
        if (!result.success) throw new Error(result.message);
        outcome = "started";
        return;
      }
      let metadata = await boardTurnMetadata()?.(1, origin, message.userMessageMetadata) ?? message.userMessageMetadata;
      if (handoff) metadata = await handoffMetadata(handoff, message.displayText, target, metadata);
      const result = await submitUserMessage(
        {
          sessionId,
          ...(workspaceId ? { workspaceId } : {}),
          ...(continueFromTurnId ? { continueFromTurnId } : {}),
          text: message.text,
          ...(clientTurnId ? { turnId: clientTurnId } : {}),
          ...(external || metadata ? { displayText: message.displayText } : {}),
          ...(metadata ? { userMessageMetadata: metadata } : {}),
          agentType,
          ...(attachments.length ? { attachments } : {}),
          ...(references.length ? { sendDuringTurn: "queue" } : sendDuringTurn ? { sendDuringTurn } : {}),
        },
        route,
      );
      if (handoff && result.outcome === "started") {
        clearAcceptedHandoff(target, handoff);
        if (target.connection === backendConnection() && agentTypeOf(sessionId, device) === owner
          && (!runningTurns()[origin] || runningTurns()[origin] === result.turnId)) {
          bindAcpTurnAgent(sessionId, device, agentType);
        }
      }
      if (source) {
        if (!result.forkedSessionId) throw new Error(tr("sessions.externalHistoryUpdateHost"));
        if (result.outcome === "failed") restoreDraft();
        else outcome = result.outcome;
        if (target.isVisible()) {
          const forkedKey = `${device}/${result.forkedSessionId}`;
          if (result.outcome === "started" && result.turnId) {
            runningTurns.update(current => ({ ...current, [forkedKey]: result.turnId }));
          }
          selectSecondarySession(result.forkedSessionId, device, workspaceId);
          if (result.outcome === "started" && result.turnId) {
            setSecondaryPendingTurn(result.forkedSessionId, message.displayText, result.turnId, outgoingImages, pendingRefDraft);
          }
          if (result.outcome === "failed") {
            transferComposerDraft(target, secondaryComposerDraft.capture(), draft);
            secondaryTurnError.set(result.error || tr("sessions.externalHistorySendFailed"));
          }
        }
        return;
      }
      outcome = result.outcome;
      if (followup && applySteeringReceipt(followup, result, Boolean(previewSteering), runningTurns()[origin])) return;
      if (result.outcome === "failed") throw new Error(result.error || tr("genui.sendFailed"));
      if (!target.isVisible()) return;
      if (result.outcome === "started") {
        bindSecondaryPendingTurnId(sessionId, result.turnId, message.displayText, outgoingImages);
      } else {
        if (!running && secondaryRunningTurnId() !== result.turnId) {
          clearSecondaryPendingTurn(sessionId, origin, clientTurnId);
        }
        if (result.outcome === "queued" && references.length && secondarySessionKey() === origin) {
          secondarySendNotice.set(tr("sessions.sessionReferenceQueues"));
        }
        if (result.outcome === "steered" && !result.queueItemId) void loadSecondaryTurns(sessionId, { silent: true });
      }
    } catch (error) {
      if (followup) dismissSteeringBubble(origin, followup.turnId);
      if (!running) clearSecondaryPendingTurn(sessionId, origin, clientTurnId);
      restoreDraft();
      if (target.isVisible()) {
        secondaryTurnError.set(error instanceof Error ? error.message : String(error));
      }
    } finally {
      finishContinuation?.();
    }
  });
  return outcome;
}

export const stoppingSecondaryTurn = signal<boolean>(false);

export async function stopSecondaryTurn(): Promise<void> {
  if (stoppingSecondaryTurn()) return;
  const sessionId = secondarySessionId();
  const key = secondarySessionKey();
  if (!sessionId || !key) return;
  const device = secondarySessionDevice();
  const fleetRunning = fleetActive() && fleetSessionRow(device, sessionId)?.status === "running";
  const turnId = secondaryRunningTurnId() ?? runningTurns()[key] ?? null;
  if (!turnId && !fleetRunning) return;

  stoppingSecondaryTurn.set(true);
  try {
    await runStep(async () => {
      try {
        await invokeCommand<{ turnId: string; method: string }>(
          "stop_dialog_turn",
          { sessionId, ...(turnId ? { dialogTurnId: turnId } : {}) },
          secondaryRouteOptions(device),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error ?? "");
        if (!/no running turn to stop/i.test(message)) throw error;
      }
      if (turnId && runningTurns()[key] && runningTurns()[key] !== turnId) return;
      clearQuestionsForSession(sessionId, device);
      clearPermissionsForSession(sessionId, device);
      runningTurns.update(current => {
        if (turnId && current[key] !== turnId) return current;
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      void refreshSessionsSilently();
      if (secondarySessionKey() !== key) return;
      void loadSecondaryTurns(sessionId, { silent: true }).then(loaded => {
        if (loaded && secondarySessionKey() === key) {
          clearSecondaryStreamedText();
          clearSecondaryPendingTurn(sessionId, key, turnId ?? undefined);
        }
      });
    });
  } finally {
    stoppingSecondaryTurn.set(false);
  }
}

export async function createSecondarySession(
  workspaceId?: string | null,
  deviceId?: string | null,
  agentType?: string | null,
  reuseBlank?: BlankSessionPreference,
): Promise<void> {
  const targetWs = workspaceId || secondaryWorkspaceId() || activeWorkspaceId();
  if (!targetWs) return;
  const device = fleetActive() ? (deviceId || secondarySessionDevice() || deviceContext()) : "";
  const originalSession = secondarySessionKey();
  const wasOpen = splitPaneOpen();
  const targetWsRoot = fleetActive()
    ? fleetWorkspaceByKey({ deviceId: device, workspaceId: targetWs })?.rootPath
    : workspaces().find(item => item.id === targetWs)?.rootPath;

  await runStep(async () => {
    const created = await createSession(
      {
        sessionName: tr("nav.newSession"),
        ...(reuseBlank ? { reuseBlank } : {}),
        agentType: agentType || chosenAgentType(),
        workspaceId: targetWs,
        ...(targetWsRoot ? { workspacePath: targetWsRoot } : {}),
      },
      device ? { target: device } : undefined,
    );
    refreshCreatedSessionRow(targetWs, device, created?.sessionId);
    if (created?.sessionId) {
      if (!created.reused) {
        const createdModel = (created.modelId ?? created.modelName ?? "").trim() || undefined;
        notifySessionCreated({ sessionId: created.sessionId, deviceId: device, workspaceId: targetWs, modelId: createdModel });
      }
      if (secondarySessionKey() !== originalSession || splitPaneOpen() !== wasOpen) return;
      if (created.reused) {
        selectSecondarySession(created.sessionId, device, targetWs);
        return;
      }
      rememberWorkspaceSessionSummaries(device, [{
        sessionId: created.sessionId,
        sessionName: created.sessionName || tr("nav.newSession"),
        agentType: created.agentType || agentType || chosenAgentType(),
        workspaceId: targetWs,
        ...(device ? { deviceId: device } : {}),
        status: "active",
        persistedStatus: "active",
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        lastUpdated: Date.now(),
        messageCount: 0,
      }]);
      selectSecondarySession(created.sessionId, device, targetWs, { freshlyCreated: true });
    }
  });
}

// Wire the bridge so `state.ts` and `agentEvents.ts` can coordinate with Pane 1
// without circular module imports.
registerSecondaryPaneBridge({
  selectSession: selectSecondarySession,
  loadTurns: loadSecondaryTurns,
  clearIfMatches: predicate => {
    if (!splitPaneOpen()) return;
    if (predicate.deviceId !== undefined && secondarySessionDevice() !== predicate.deviceId) return;
    if (predicate.sessionId && secondarySessionId() === predicate.sessionId) {
      clearSecondarySession();
    } else if (predicate.workspaceId && secondaryWorkspaceId() === predicate.workspaceId) {
      clearSecondarySession();
    }
  },
  getTurns: () => secondaryTurns(),
  getPendingTurn: () => secondaryPendingTurnState(),
  setPendingTurn: setSecondaryPendingTurn,
  bindPendingTurnId: bindSecondaryPendingTurnId,
  clearPendingTurn: clearSecondaryPendingTurn,
  setTurnError: message => secondaryTurnError.set(message),
});

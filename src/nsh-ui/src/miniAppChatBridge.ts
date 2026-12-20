// Unified 2.0 MiniApp ↔ normal-session chat bridge and compact floating chat state.
//
// MiniApps no longer own hidden dedicated sessions in 2.0. Every Agentic MiniApp
// works directly against the user's normal session (defaulting to the primary
// assistant workspace's session when launched standalone, or the active session
// on the left when docked in the right `auxPane` sidebar).
//
// Two surfaces share the exact same narrow phone-width floating chat window:
// 1. The bottom-left account menu's "Compact mode" entry.
// 2. Standalone Agentic MiniApps invoking `app.chat.open(...)` / `toggle(...)`.

import { computed, signal } from "nsh";
import { invokeCommand, listenEvent, fleetActive } from "./bridge";
import { primaryAssistantId } from "./assistantStore";
import {
  activeScene,
  activeSessionDevice,
  activeSessionId,
  activeWorkspace,
  activeWorkspaceId,
  auxPaneOpen,
  auxPaneTab,
  composerText,
  createSessionInWorkspace,
  deviceContext,
  loadWorkspaces,
  navigateScene,
  registerMiniAppSendInterceptor,
  requestComposerFocus,
  selectSession,
  selectWorkspace,
  sendTurn,
  sessions,
  workspaces,
  workspacesLoaded,
  type MiniAppSendInterceptorInput,
} from "./state";
import type { SpaceChatHostMode, SpaceFrameSession, SpaceWindowChatHooks } from "./spaceFrame";
import type { ImageAttachment } from "./attachmentStore";
import { fleetNavigator } from "./fleetStore";

export type CompactChatMode = "compact" | "miniapp";

export interface ActiveMiniAppChatClaim {
  id: string;
  appId: string;
  appName: string;
  deviceId: string;
  hostMode: () => SpaceChatHostMode;
  title: string;
  placeholder: string;
  welcomeTitle: string;
  welcomeSubtitle: string;
  suggestions: string[];
  dispatchUserMessage: (payload: Record<string, unknown>) => void;
  deliverAgentEvent: (payload: Record<string, unknown>) => void;
}

export interface CompactChatHostController {
  open(mode: CompactChatMode): void;
  close(restoreMain?: boolean): void;
  focus(): void;
  setPinned(pinned: boolean): void;
}

export const activeMiniAppChat = signal<ActiveMiniAppChatClaim | null>(null);
export const miniAppChatDetached = signal(false);
export const compactChatOpen = signal(false);
export const compactChatMode = signal<CompactChatMode | null>(null);
export const compactChatPinned = signal(true);
const compactChatHost = signal<CompactChatHostController | null>(null);
export const compactChatNativeAvailable = computed(() => compactChatHost() !== null);

let claimCounter = 0;

interface PendingUserMessage {
  requestId: string;
  claimId: string;
  dispatchedSend: boolean;
  resolve: (value: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingUserMessages = new Map<string, PendingUserMessage>();

function markClaimSendDispatched(claimId: string): void {
  for (const pending of pendingUserMessages.values()) {
    if (pending.claimId === claimId) {
      pending.dispatchedSend = true;
    }
  }
}
const trackedNormalTurns = new Map<
  string,
  {
    sessionId: string;
    turnId: string;
    deliver: (payload: Record<string, unknown>) => void;
  }
>();

let agentEventListenersInstalled = false;

const FORWARDED_AGENT_EVENTS = [
  "dialog-turn-started",
  "model-round-started",
  "model-round-completed",
  "text-chunk",
  "tool-event",
  "dialog-turn-completed",
  "dialog-turn-failed",
  "dialog-turn-cancelled",
  "dialog-turn-interrupted",
  "subagent-session-linked",
] as const;

function ensureAgentEventForwarding(): void {
  if (agentEventListenersInstalled) return;
  agentEventListenersInstalled = true;
  for (const shortName of FORWARDED_AGENT_EVENTS) {
    listenEvent<Record<string, unknown>>(`agentic://${shortName}`, payload => {
      if (trackedNormalTurns.size === 0 || !payload || typeof payload !== "object") return;
      const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
      const parentSessionId = typeof payload.parentSessionId === "string" ? payload.parentSessionId : "";
      const turnId = typeof payload.turnId === "string" ? payload.turnId : "";
      const enriched = { ...payload, sourceEvent: shortName };
      for (const [key, tracked] of [...trackedNormalTurns.entries()]) {
        const matchesSession =
          (sessionId && sessionId === tracked.sessionId) ||
          (shortName === "subagent-session-linked" && parentSessionId === tracked.sessionId);
        if (!matchesSession) continue;
        if (turnId && tracked.turnId && turnId !== tracked.turnId && shortName !== "subagent-session-linked") {
          continue;
        }
        tracked.deliver(enriched);
        if (
          shortName === "dialog-turn-completed" ||
          shortName === "dialog-turn-failed" ||
          shortName === "dialog-turn-cancelled" ||
          shortName === "dialog-turn-interrupted"
        ) {
          trackedNormalTurns.delete(key);
        }
      }
    });
  }
}

export function installCompactChatHost(controller: CompactChatHostController | null): void {
  compactChatHost.set(controller);
}

export function setCompactChatPinned(pinned: boolean): void {
  compactChatPinned.set(pinned);
  compactChatHost()?.setPinned(pinned);
}

export function detachMiniAppChat(): void {
  miniAppChatDetached.set(true);
}

export function reattachMiniAppChat(): void {
  miniAppChatDetached.set(false);
}

/** Finds the primary assistant workspace on `targetDevice`, or falls back to the active workspace. */
async function resolveAssistantWorkspace(targetDevice: string): Promise<{ workspaceId: string; deviceId: string } | null> {
  if (!workspacesLoaded()) {
    await loadWorkspaces({ autoOpenRecent: false }).catch(() => undefined);
  }
  const primaryId = primaryAssistantId();
  if (fleetActive()) {
    const nav = fleetNavigator();
    const deviceNode =
      nav?.devices.find(d => d.deviceId === targetDevice) ??
      nav?.devices.find(d => d.deviceId === deviceContext()) ??
      nav?.devices[0];
    if (deviceNode) {
      const assistantWs =
        deviceNode.workspaces.find(ws => ws.isPrimaryAssistant === true) ??
        (primaryId ? deviceNode.workspaces.find(ws => ws.workspaceId === primaryId) : undefined) ??
        deviceNode.workspaces.find(ws => (ws.kind ?? "").toLowerCase() === "assistant") ??
        deviceNode.workspaces[0];
      if (assistantWs) {
        return { workspaceId: assistantWs.workspaceId, deviceId: deviceNode.deviceId };
      }
    }
  }
  const all = workspaces();
  let assistantWs =
    (primaryId ? all.find(ws => ws.id === primaryId) : undefined) ??
    all.find(ws => (ws.workspaceKind ?? "").toLowerCase() === "assistant");
  if (!assistantWs) {
    try {
      const route = fleetActive() && targetDevice ? { target: targetDevice } : undefined;
      const fetched = await invokeCommand<{ id?: string } | null>("get_primary_assistant_workspace", {}, route);
      if (fetched?.id) {
        await loadWorkspaces({ autoOpenRecent: false }).catch(() => undefined);
        const match = workspaces().find(ws => ws.id === fetched.id);
        if (match) {
          assistantWs = match;
        } else {
          return { workspaceId: fetched.id, deviceId: targetDevice };
        }
      }
    } catch {
      // Fall back to active workspace below.
    }
  }
  if (assistantWs) {
    return { workspaceId: assistantWs.id, deviceId: targetDevice };
  }
  const activeWsId = activeWorkspaceId();
  if (activeWsId) {
    return { workspaceId: activeWsId, deviceId: targetDevice };
  }
  return all[0] ? { workspaceId: all[0].id, deviceId: targetDevice } : null;
}

/**
 * Ensures a normal session is active for MiniApp / compact-chat interaction.
 * In sidebar mode, preserves the already-open normal session; in standalone mode,
 * defaults to the primary assistant workspace's normal session.
 */
export async function ensureNormalSessionForMiniApp(options?: {
  deviceId?: string;
  preferPrimaryAssistant?: boolean;
}): Promise<{ sessionId: string; deviceId: string; workspaceId: string; workspacePath: string } | null> {
  const targetDevice = fleetActive() ? (options?.deviceId || deviceContext()) : "";
  const preferAssistant = options?.preferPrimaryAssistant !== false;
  const currentSession = activeSessionId();
  const currentWorkspace = activeWorkspace();

  if (currentSession) {
    const alreadyAssistant = (currentWorkspace?.workspaceKind ?? "").toLowerCase() === "assistant";
    const sameDevice = !fleetActive() || !targetDevice || activeSessionDevice() === targetDevice;
    if ((!preferAssistant || alreadyAssistant) && sameDevice) {
      return {
        sessionId: currentSession,
        deviceId: activeSessionDevice(),
        workspaceId: activeWorkspaceId() ?? "",
        workspacePath: currentWorkspace?.rootPath ?? "",
      };
    }
  }

  const target = await resolveAssistantWorkspace(targetDevice);
  if (!target) {
    if (currentSession) {
      return {
        sessionId: currentSession,
        deviceId: activeSessionDevice(),
        workspaceId: activeWorkspaceId() ?? "",
        workspacePath: currentWorkspace?.rootPath ?? "",
      };
    }
    return null;
  }

  if (activeWorkspaceId() !== target.workspaceId || (fleetActive() && deviceContext() !== target.deviceId)) {
    selectWorkspace(target.workspaceId, { deviceId: target.deviceId, loadSessions: true });
  }

  // Prefer the newest existing normal session in that workspace; otherwise create one.
  if (fleetActive()) {
    const dev = fleetNavigator()?.devices.find(d => d.deviceId === target.deviceId);
    const ws = dev?.workspaces.find(w => w.workspaceId === target.workspaceId);
    const newest = ws?.sessions?.[0];
    if (newest?.sessionId) {
      selectSession(newest.sessionId, target.deviceId, target.workspaceId);
      return {
        sessionId: newest.sessionId,
        deviceId: target.deviceId,
        workspaceId: target.workspaceId,
        workspacePath: activeWorkspace()?.rootPath ?? "",
      };
    }
  } else {
    const existing = sessions().find(row => !row.workspaceId || row.workspaceId === target.workspaceId);
    if (existing?.sessionId) {
      selectSession(existing.sessionId, "", target.workspaceId);
      return {
        sessionId: existing.sessionId,
        deviceId: "",
        workspaceId: target.workspaceId,
        workspacePath: activeWorkspace()?.rootPath ?? "",
      };
    }
  }

  const createdId = await createSessionInWorkspace("New Chat");
  const finalSessionId = createdId || activeSessionId();
  if (!finalSessionId) return null;
  return {
    sessionId: finalSessionId,
    deviceId: activeSessionDevice(),
    workspaceId: activeWorkspaceId() ?? target.workspaceId,
    workspacePath: activeWorkspace()?.rootPath ?? "",
  };
}

export async function openCompactChat(
  mode: CompactChatMode,
  options?: {
    draft?: string;
    deviceId?: string;
    focusOnly?: boolean;
    preferPrimaryAssistant?: boolean;
  },
): Promise<{ mode: CompactChatMode | "sidebar"; sessionId: string | null }> {
  if (mode === "miniapp") {
    miniAppChatDetached.set(false);
  }
  const session = await ensureNormalSessionForMiniApp({
    deviceId: options?.deviceId,
    preferPrimaryAssistant: options?.preferPrimaryAssistant ?? mode === "miniapp",
  });
  if (typeof options?.draft === "string" && options.draft.trim()) {
    composerText.set(options.draft);
  }
  if (options?.focusOnly) {
    if (activeScene() !== "sessions") navigateScene("sessions");
    requestComposerFocus();
    return { mode: "sidebar", sessionId: session?.sessionId ?? activeSessionId() };
  }
  compactChatMode.set(mode);
  compactChatOpen.set(true);
  compactChatHost()?.open(mode);
  requestComposerFocus();
  return { mode, sessionId: session?.sessionId ?? activeSessionId() };
}

export async function toggleCompactChat(
  mode: CompactChatMode,
  options?: { draft?: string; deviceId?: string; focusOnly?: boolean },
): Promise<{ open: boolean; mode: CompactChatMode | "sidebar"; sessionId: string | null }> {
  if (options?.focusOnly) {
    const res = await openCompactChat(mode, options);
    return { open: true, mode: res.mode, sessionId: res.sessionId };
  }
  if (compactChatOpen()) {
    closeCompactChat();
    return { open: false, mode, sessionId: activeSessionId() };
  }
  const res = await openCompactChat(mode, options);
  return { open: true, mode: res.mode, sessionId: res.sessionId };
}

export function closeCompactChat(options?: { restoreMain?: boolean }): void {
  const prevMode = compactChatMode();
  const shouldRestore = options?.restoreMain ?? prevMode === "compact";
  compactChatOpen.set(false);
  compactChatMode.set(null);
  compactChatHost()?.close(shouldRestore);
}

/** Restores the full main window to the Sessions view and closes the compact window. */
export function expandCompactChatToMainWindow(): void {
  compactChatOpen.set(false);
  compactChatMode.set(null);
  navigateScene("sessions");
  compactChatHost()?.close(true);
}

function normalizeIncomingImages(raw: unknown): ImageAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ImageAttachment[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const dataUrl = String(record.data_url ?? record.dataUrl ?? "").trim();
    if (!dataUrl) continue;
    const mimeType = String(record.mime_type ?? record.mimeType ?? "image/png");
    out.push({
      id: String(record.id ?? `miniapp-img-${Date.now()}-${i}`),
      name: String((record.metadata as Record<string, unknown> | undefined)?.name ?? `image-${i + 1}`),
      mimeType,
      dataUrl,
      fileSize: dataUrl.length,
    });
  }
  return out.length > 0 ? out : undefined;
}

async function interceptNormalSessionSend(input: MiniAppSendInterceptorInput): Promise<boolean> {
  const claim = activeMiniAppChat();
  if (!claim || miniAppChatDetached()) return false;
  // Only intercept while the MiniApp is actually relevant to the user:
  // either floating compact chat was opened for this MiniApp, or the MiniApp is docked in auxPane.
  const hostMode = claim.hostMode();
  const activeInSidebar = hostMode === "sidebar" && auxPaneOpen() && auxPaneTab() === "space";
  const activeInCompact = compactChatOpen() && compactChatMode() === "miniapp";
  if (!activeInSidebar && !activeInCompact) return false;

  const requestId = `miniapp-chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const entry: PendingUserMessage = {
    requestId,
    claimId: claim.id,
    dispatchedSend: false,
    resolve: () => undefined,
    timer: setTimeout(() => undefined, 0),
  };
  clearTimeout(entry.timer);
  const completed = new Promise<unknown>(resolve => {
    entry.timer = setTimeout(() => {
      pendingUserMessages.delete(requestId);
      resolve({ timedOut: true });
    }, 15_000);
    entry.resolve = value => {
      clearTimeout(entry.timer);
      pendingUserMessages.delete(requestId);
      resolve(value);
    };
    pendingUserMessages.set(requestId, entry);
  });

  claim.dispatchUserMessage({
    requestId,
    text: input.text,
    displayText: input.displayText,
    sessionId: input.sessionId,
    workspacePath: activeWorkspace()?.rootPath || undefined,
    imageContexts: input.imageContexts,
    source: "nsh-normal-session",
  });

  const outcome = (await completed) as {
    error?: string;
    timedOut?: boolean;
    passThrough?: boolean;
    handled?: boolean;
  } | null;
  if (outcome?.timedOut === true || outcome?.passThrough === true) {
    return false;
  }
  if (outcome && typeof outcome.error === "string" && outcome.error.includes("no chat:userMessage handler")) {
    return false;
  }
  if (!entry.dispatchedSend && !outcome?.handled && !outcome?.error) {
    return false;
  }
  return true;
}

registerMiniAppSendInterceptor(interceptNormalSessionSend);

function readStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
}

/**
 * Creates a `SpaceWindowChatHooks` binding a MiniApp frame (`SpacePage`, `auxPane`,
 * or standalone desktop window) directly onto the 2.0 normal session and compact
 * floating chat window.
 */
export function createNormalSessionChatHooks(config: {
  appId: string;
  appName: () => string;
  deviceId: () => string;
  hostMode: () => SpaceChatHostMode;
  getSession: () => SpaceFrameSession | null;
}): SpaceWindowChatHooks {
  const claimId = `claim-${++claimCounter}-${config.appId}`;
  ensureAgentEventForwarding();

  const registerClaim = (params: Record<string, unknown>) => {
    const composer = params.composer && typeof params.composer === "object"
      ? (params.composer as Record<string, unknown>)
      : {};
    const welcome = params.welcome && typeof params.welcome === "object"
      ? (params.welcome as Record<string, unknown>)
      : {};
    const claim: ActiveMiniAppChatClaim = {
      id: claimId,
      appId: config.appId,
      appName: config.appName(),
      deviceId: config.deviceId(),
      hostMode: config.hostMode,
      title: typeof params.title === "string" && params.title.trim() ? params.title.trim() : config.appName(),
      placeholder: typeof composer.placeholder === "string" ? composer.placeholder.trim() : "",
      welcomeTitle: typeof welcome.title === "string" ? welcome.title.trim() : "",
      welcomeSubtitle: typeof welcome.subtitle === "string" ? welcome.subtitle.trim() : "",
      suggestions: readStringArray(welcome.suggestions ?? welcome.prompts),
      dispatchUserMessage: payload => config.getSession()?.sendEvent("chat:userMessage", payload),
      deliverAgentEvent: payload => config.getSession()?.sendEvent("agent:event", payload),
    };
    const prev = activeMiniAppChat();
    activeMiniAppChat.set(claim);
    if (!prev || prev.id !== claimId) {
      miniAppChatDetached.set(false);
    }
  };

  const releaseClaim = () => {
    if (activeMiniAppChat()?.id === claimId) {
      activeMiniAppChat.set(null);
      miniAppChatDetached.set(false);
    }
    for (const [reqId, pending] of [...pendingUserMessages.entries()]) {
      if (pending.claimId === claimId) {
        clearTimeout(pending.timer);
        pendingUserMessages.delete(reqId);
        pending.resolve({});
      }
    }
  };

  const sendMessage = async (params: Record<string, unknown>) => {
    markClaimSendDispatched(claimId);
    let promptText = String(params.text ?? params.prompt ?? "").trim();
    const displayText = String(params.displayText ?? params.userText ?? "").trim() || promptText;
    const attachments = normalizeIncomingImages(params.imageContexts ?? params.attachments);
    if (!promptText && (!attachments || attachments.length === 0)) {
      throw new Error("chat.sendMessage requires non-empty text or imageContexts");
    }
    const writtenFiles = Array.isArray(params.writtenContextFiles)
      ? params.writtenContextFiles
          .map(item => {
            if (!item || typeof item !== "object") return null;
            const rec = item as Record<string, unknown>;
            const name = typeof rec.name === "string" ? rec.name.trim() : "";
            const path = typeof rec.path === "string" ? rec.path.trim() : "";
            return name && path ? { name, path } : null;
          })
          .filter((item): item is { name: string; path: string } => item !== null)
      : [];
    if (writtenFiles.length > 0 && promptText) {
      const manifest = [
        "[MiniApp Context Files]",
        "The host materialized the following context files for this turn:",
        ...writtenFiles.map(file => `- ${file.name}: ${file.path}`),
      ].join("\n");
      promptText = `${promptText}\n\n${manifest}`;
    }
    const mode = config.hostMode();
    const ensured = await ensureNormalSessionForMiniApp({
      deviceId: config.deviceId(),
      preferPrimaryAssistant: mode !== "sidebar",
    });
    if (!ensured) {
      throw new Error("No active normal session available");
    }
    if (mode !== "sidebar" && !compactChatOpen()) {
      await openCompactChat("miniapp", {
        deviceId: config.deviceId(),
        preferPrimaryAssistant: true,
      });
    }
    let resolvedTurnId = "";
    const outcome = await sendTurn(promptText || displayText, undefined, {
      displayText,
      bypassMiniAppHook: true,
      ...(attachments ? { attachments } : {}),
      onResult: result => {
        resolvedTurnId = result.turnId || "";
      },
    });
    const sessionId = activeSessionId() || ensured.sessionId;
    if (sessionId && resolvedTurnId) {
      const key = `${sessionId}:${resolvedTurnId}`;
      trackedNormalTurns.set(key, {
        sessionId,
        turnId: resolvedTurnId,
        deliver: payload => config.getSession()?.sendEvent("agent:event", payload),
      });
    }
    return {
      sessionId,
      turnId: resolvedTurnId,
      outcome: outcome ?? "started",
    };
  };

  return {
    claim: registerClaim,
    focusSession: async () => {
      // 2.0 unifies all MiniApp turns onto normal sessions; no hidden-session hijack needed.
      await ensureNormalSessionForMiniApp({
        deviceId: config.deviceId(),
        preferPrimaryAssistant: config.hostMode() !== "sidebar",
      });
    },
    release: releaseClaim,
    clearSession: () => {
      // Keep the user's normal session intact.
    },
    setDraft: text => {
      void openCompactChat("miniapp", {
        draft: text,
        deviceId: config.deviceId(),
        focusOnly: config.hostMode() === "sidebar",
        preferPrimaryAssistant: config.hostMode() !== "sidebar",
      });
    },
    open: async params => {
      const draft = typeof params.draft === "string" ? params.draft : typeof params.text === "string" ? params.text : undefined;
      return openCompactChat("miniapp", {
        draft,
        deviceId: config.deviceId(),
        focusOnly: config.hostMode() === "sidebar",
        preferPrimaryAssistant: config.hostMode() !== "sidebar",
      });
    },
    toggle: async params => {
      const draft = typeof params.draft === "string" ? params.draft : typeof params.text === "string" ? params.text : undefined;
      return toggleCompactChat("miniapp", {
        draft,
        deviceId: config.deviceId(),
        focusOnly: config.hostMode() === "sidebar",
      });
    },
    close: () => {
      if (config.hostMode() !== "sidebar") {
        closeCompactChat();
      }
    },
    sendMessage,
    getHostMode: () => config.hostMode(),
    acceptedRun: () => {
      markClaimSendDispatched(claimId);
    },
    complete: params => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const pending = requestId ? pendingUserMessages.get(requestId) : undefined;
      if (pending) {
        pending.resolve(params);
      }
      return null;
    },
  };
}

// Per-session state for external ACP sessions: model options, dynamic config
// options, advertised slash commands, execution plans, and degraded resume
// notices. Passive views always call `observeOnly: true` so opening a session
// never spawns an external CLI process.

import { signal } from "nsh";
import {
  getAcpSessionOptions,
  setAcpSessionConfigOption,
  setAcpSessionModel,
  type AcpAvailableCommand,
  type AcpPlanEntry,
  type AcpSessionConfigOption,
  type AcpSessionOptions,
} from "./api";
import { acpClientIdOf } from "./agentModeStore";
import { backendConnection, fleetActive, listenEvent } from "./bridge";
import { captureSessionDraft } from "./composerDraftStore";
import { handoffBlockReason, requireHandoffHost, type AcpHandoffDraft } from "./acpHandoff";
import { tr, localizeHostError } from "./i18n";
import { errorMessageOf } from "./shared/errorUtils";
import {
  activeSessionDevice,
  activeSessionId,
  activeWorkspaceId,
  agentTypeOf,
  sessionKey,
  sessionSummaryOnDevice,
} from "./state";

const MAX_CACHED_ACP_SESSIONS = 64;

function setBounded<T>(current: Record<string, T>, key: string, value: T): Record<string, T> {
  if (current[key] === value) return current;
  const keys = Object.keys(current);
  if (keys.length >= MAX_CACHED_ACP_SESSIONS && !(key in current)) {
    const trimmed = Object.fromEntries(keys.slice(keys.length - MAX_CACHED_ACP_SESSIONS + 1).map(k => [k, current[k]!]));
    return { ...trimmed, [key]: value };
  }
  return { ...current, [key]: value };
}

type CachedAcpOptions = { clientId: string; options: AcpSessionOptions };

export const acpSessionOptionsByKey = signal<Record<string, CachedAcpOptions>>({});
export const acpSessionCommandsByKey = signal<Record<string, AcpAvailableCommand[]>>({});
export const acpSessionPlanByKey = signal<Record<string, AcpPlanEntry[]>>({});
const mutations = signal<Record<string, { loading: boolean; error?: string }>>({});

export function acpOptionMutation(sessionId: string | null, deviceId: string, agent: string) {
  const client = acpClientIdOf(agent);
  if (!sessionId || !client) return undefined;
  return mutations()[clientKey(sessionKey(sessionId, deviceId), client)];
}

const inFlightObserve = new Map<string, Promise<AcpSessionOptions | null>>();
let subscribed = false;

function routeFor(deviceId: string) {
  return fleetActive() && deviceId ? { target: deviceId } : undefined;
}

function clientKey(key: string, clientId: string): string {
  return JSON.stringify([key, clientId]);
}

/** The next message and the model/command controls follow the proposed recipient.
 * Running turns, cancellation and permission replies always use the admitted agent. */
export function composerAgentType(sessionId: string | null, deviceId = activeSessionDevice()): string {
  const owner = agentTypeOf(sessionId, deviceId);
  if (!sessionId || !acpClientIdOf(owner)) return owner;
  const handoff = captureSessionDraft(sessionKey(sessionId, deviceId)).read().acpHandoff;
  return handoff && handoff.fromClientId === acpClientIdOf(owner) ? "acp:" + handoff.toClientId : owner;
}

export async function previewAcpHandoff(selection: Omit<AcpHandoffDraft, "status" | "excerpts" | "selected">): Promise<void> {
  const { sessionId, deviceId, workspaceId, fromClientId, toClientId } = selection;
  const key = sessionKey(sessionId, deviceId);
  const target = captureSessionDraft(key);
  const pending: AcpHandoffDraft = { ...selection, status: "loading", excerpts: [], selected: [] };
  target.update(draft => ({ ...draft, acpHandoff: pending }));
  const publish = (next: AcpHandoffDraft) => {
    if (target.connection !== backendConnection()) return;
    target.update(draft => draft.acpHandoff === pending ? { ...draft, acpHandoff: next } : draft);
  };
  try {
    const { handoffExcerpts, handoffRevision, ...options } = await getAcpSessionOptions({
      sessionId, workspaceId, clientId: toClientId, handoffFromClientId: fromClientId, observeOnly: true,
    }, routeFor(deviceId));
    if (target.read().acpHandoff !== pending || target.connection !== backendConnection()) return;
    if (!options.supportsAgentHandoff || !Array.isArray(handoffExcerpts)) {
      throw new Error(tr("sessions.handoffUnsupported"));
    }
    storeOptions(key, toClientId, options);
    publish({ ...pending, status: "ready", excerpts: handoffExcerpts, revision: handoffRevision,
      selected: handoffExcerpts.map(item => item.turnId) });
  } catch (error) {
    publish({ ...pending, status: "failed", error: localizeHostError(errorMessageOf(error)) });
  }
}

function storeOptions(key: string, clientId: string, options: AcpSessionOptions): void {
  key = clientKey(key, clientId);
  acpSessionOptionsByKey.update(current => setBounded(current, key, { clientId, options }));
  if (Array.isArray(options.availableCommands)) {
    acpSessionCommandsByKey.update(current => setBounded(current, key, options.availableCommands!));
  }
}

export function subscribeAcpSessionEvents(): void {
  if (subscribed) return;
  subscribed = true;
  listenEvent<Record<string, unknown>>("agentic://acp-available-commands-updated", (payload, meta) => {
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
    const commands = Array.isArray(payload?.commands) ? (payload.commands as AcpAvailableCommand[]) : null;
    if (!sessionId || !commands) return;
    const clientId = typeof payload.clientId === "string" ? payload.clientId : acpClientIdOf(agentTypeOf(sessionId, meta.origin));
    if (!clientId) return;
    const key = clientKey(sessionKey(sessionId, meta.origin), clientId);
    acpSessionCommandsByKey.update(current => setBounded(current, key, commands));
  });
  listenEvent<Record<string, unknown>>("agentic://acp-plan-updated", (payload, meta) => {
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
    const entries = Array.isArray(payload?.entries) ? (payload.entries as AcpPlanEntry[]) : null;
    if (!sessionId || !entries) return;
    const clientId = typeof payload.clientId === "string" ? payload.clientId : acpClientIdOf(agentTypeOf(sessionId, meta.origin));
    if (!clientId) return;
    const key = clientKey(sessionKey(sessionId, meta.origin), clientId);
    acpSessionPlanByKey.update(current => setBounded(current, key, entries));
  });
  listenEvent<Record<string, unknown>>("agentic://acp-session-options-changed", (payload, meta) => {
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
    const clientId = typeof payload?.clientId === "string" ? payload.clientId : "";
    if (!sessionId || !clientId) return;
    const device = meta.origin || "";
    const row = sessionSummaryOnDevice(sessionId, device);
    const workspaceId = row?.workspaceId || (sessionId === activeSessionId() && device === activeSessionDevice() ? activeWorkspaceId() : null);
    void observeAcpSessionOptions(sessionId, `acp:${clientId}`, workspaceId, device, true);
  });
}

export function acpOptionsForSession(sessionId: string | null, deviceId = activeSessionDevice()): AcpSessionOptions | null {
  if (!sessionId) return null;
  const id = acpClientIdOf(composerAgentType(sessionId, deviceId));
  return id ? acpSessionOptionsByKey()[clientKey(sessionKey(sessionId, deviceId), id)]?.options ?? null : null;
}

export function acpCommandsForSession(sessionId: string | null, deviceId = activeSessionDevice()): AcpAvailableCommand[] {
  if (!sessionId) return [];
  const id = acpClientIdOf(composerAgentType(sessionId, deviceId));
  if (!id) return [];
  const key = clientKey(sessionKey(sessionId, deviceId), id);
  return acpSessionCommandsByKey()[key] ?? acpOptionsForSession(sessionId, deviceId)?.availableCommands ?? [];
}

export function acpPlanForSession(sessionId: string | null, deviceId = activeSessionDevice()): AcpPlanEntry[] {
  if (!sessionId) return [];
  const id = acpClientIdOf(agentTypeOf(sessionId, deviceId));
  return id ? acpSessionPlanByKey()[clientKey(sessionKey(sessionId, deviceId), id)] ?? [] : [];
}

/** Reads `customMetadata.acpLastResumeError` reported by the host on degraded history resume. */
export function acpResumeErrorForSession(sessionId: string | null, deviceId = activeSessionDevice()): string {
  if (!sessionId) return "";
  const row = sessionSummaryOnDevice(sessionId, deviceId);
  const fields = row?.customMetadata as Record<string, unknown> | undefined;
  const client = acpClientIdOf(agentTypeOf(sessionId, deviceId));
  if (fields?.acpClientId && fields.acpClientId !== client) return "";
  const raw = fields?.acpLastResumeError;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Passively reads persisted/cached ACP options (`observeOnly: true`) so opening
 * or viewing an ACP session never spawns a subprocess.
 */
export async function observeAcpSessionOptions(
  sessionId: string | null,
  agentType: string,
  workspaceId: string | null,
  deviceId = activeSessionDevice(),
  force = false,
): Promise<AcpSessionOptions | null> {
  const clientId = acpClientIdOf(agentType);
  if (!sessionId || !clientId) return null;
  subscribeAcpSessionEvents();
  const key = sessionKey(sessionId, deviceId);
  const cached = acpSessionOptionsByKey()[clientKey(key, clientId)];
  if (!force && cached && cached.clientId === clientId) {
    return cached.options;
  }
  const connection = backendConnection();
  const flightKey = `${key}\u0000${clientId}`;
  const existing = inFlightObserve.get(flightKey);
  if (existing && !force) return existing;
  const promise = (async () => {
    try {
      const options = await getAcpSessionOptions(
        {
          sessionId,
          clientId,
          observeOnly: true,
          ...(workspaceId ? { workspaceId } : {}),
        },
        routeFor(deviceId),
      );
      if (backendConnection() !== connection) return null;
      storeOptions(key, clientId, options);
      return options;
    } catch {
      return null;
    }
  })();
  inFlightObserve.set(flightKey, promise);
  void promise.finally(() => {
    if (inFlightObserve.get(flightKey) === promise) inFlightObserve.delete(flightKey);
  });
  return promise;
}

async function guardRecipientSettings(sessionId: string, deviceId: string, workspaceId: string | null, agent: string) {
  const target = captureSessionDraft(sessionKey(sessionId, deviceId));
  const draft = target.read().acpHandoff;
  if (!draft) {
    if (agent !== agentTypeOf(sessionId, deviceId)) throw new Error(tr("sessions.handoffStale"));
    return;
  }
  const reason = handoffBlockReason(draft, sessionId, deviceId, workspaceId ?? undefined,
    agentTypeOf(sessionId, deviceId), false);
  if (reason || agent !== "acp:" + draft.toClientId) throw new Error(reason || tr("sessions.handoffStale"));
  await requireHandoffHost(draft, target);
  if (agent !== composerAgentType(sessionId, deviceId)) throw new Error(tr("sessions.handoffStale"));
}

/** Keep progress and failures with the agent and device that initiated the operation. */
async function changeOptions(
  sessionId: string | null, agent: string, workspaceId: string | null, deviceId: string,
  execute: (request: { sessionId: string; clientId: string; workspaceId?: string }) => Promise<AcpSessionOptions>,
): Promise<AcpSessionOptions | null> {
  const clientId = acpClientIdOf(agent);
  if (!sessionId || !clientId) return null;
  const session = sessionKey(sessionId, deviceId);
  const key = clientKey(session, clientId);
  if (mutations()[key]?.loading) return null;
  const connection = backendConnection();
  mutations.update(current => setBounded(current, key, { loading: true }));
  let error: string | undefined;
  try {
    await guardRecipientSettings(sessionId, deviceId, workspaceId, agent);
    if (backendConnection() !== connection) return null;
    const options = await execute({ sessionId, clientId, ...(workspaceId ? { workspaceId } : {}) });
    if (backendConnection() !== connection) return null;
    storeOptions(session, clientId, options);
    return options;
  } catch (cause) {
    if (backendConnection() === connection) error = errorMessageOf(cause);
    return null;
  } finally {
    mutations.update(current => setBounded(current, key, { loading: false, error }));
  }
}

/** Only an explicit request may connect the agent to retrieve live options. */
export function connectAcpSessionOptions(
  sessionId: string | null,
  agentType: string,
  workspaceId: string | null,
  deviceId = activeSessionDevice(),
): Promise<AcpSessionOptions | null> {
  subscribeAcpSessionEvents();
  return changeOptions(sessionId, agentType, workspaceId, deviceId, request =>
    getAcpSessionOptions({ ...request, observeOnly: false }, routeFor(deviceId)));
}

export async function selectAcpSessionModel(
  sessionId: string | null,
  agentType: string,
  modelId: string,
  workspaceId: string | null,
  deviceId = activeSessionDevice(),
): Promise<boolean> {
  if (!modelId) return false;
  return Boolean(await changeOptions(sessionId, agentType, workspaceId, deviceId, request =>
    setAcpSessionModel({ ...request, modelId }, routeFor(deviceId))));
}

export async function updateAcpSessionConfig(
  sessionId: string | null,
  agentType: string,
  configId: string,
  value: { type: "select"; value: string } | { type: "boolean"; value: boolean },
  workspaceId: string | null,
  deviceId = activeSessionDevice(),
): Promise<boolean> {
  if (!configId) return false;
  return Boolean(await changeOptions(sessionId, agentType, workspaceId, deviceId, request =>
    setAcpSessionConfigOption({ ...request, configId, value }, routeFor(deviceId))));
}

/** Display label for the model capsule when a session runs on an external ACP agent. */
export function acpModelLabelForSession(
  sessionId: string | null,
  agentLabelText: string,
  deviceId = activeSessionDevice(),
): string {
  const options = acpOptionsForSession(sessionId, deviceId);
  if (options?.currentModelId) {
    const found = options.availableModels.find(m => m.id === options.currentModelId);
    return found?.name || options.currentModelId;
  }
  return agentLabelText;
}

/** Non-model config options declared by the ACP agent (model selector is rendered separately). */
export function acpExtraConfigOptions(options: AcpSessionOptions | null): AcpSessionConfigOption[] {
  if (!options) return [];
  const modelConfigId = options.modelConfigId;
  return options.configOptions.filter(opt => opt.id !== modelConfigId && opt.category !== "model");
}

/** Passive sync helper for the active session whenever its agentType is `acp:*`. */
export function syncActiveAcpSessionOptions(): void {
  const sessionId = activeSessionId();
  const deviceId = activeSessionDevice();
  const agent = agentTypeOf(sessionId, deviceId);
  if (!sessionId || !acpClientIdOf(agent)) return;
  const row = sessionSummaryOnDevice(sessionId, deviceId);
  const workspaceId = row?.workspaceId || activeWorkspaceId();
  void observeAcpSessionOptions(sessionId, agent, workspaceId, deviceId);
}

// What the composer shows about the session beyond its text: the permission mode
// the next tool call runs under, and how full the model's context window is.
//
// Permission mode: `get_session_permission_mode` answers the session's own
// choice (`null` when it follows the user-level default, which
// `permissionPolicyStore` reads) and a one-off override of the running turn.
// A press writes `update_session_permission_mode`; while a turn runs the same
// choice also goes to `update_active_turn_permission_mode`, so the running turn
// picks it up at its next model round, as the desktop's composer does. A host
// without the commands (older build, plain Peer) hides the pill instead of
// pretending a mode was set.
//
// Context usage: `agentic://token-usage-updated` reports the tokens the last
// request sent and the window it ran in; ACP agents report
// `agentic://acp-context-usage-updated` instead. Nothing is estimated here — a
// session without either reading shows no ring.

import { computed, signal } from "nsh";
import type { TranscriptContextUsage } from "./api";
import { backendConnection, invokeCommand, listenEvent, type InvokeCommandOptions } from "./bridge";
import { tr } from "./i18n";
import { ensurePermissions, permissionMode, type PermissionMode } from "./permissionPolicyStore";
import { acpClientIdOf } from "./shared/acpIdentity";
import { activeSessionDevice, activeSessionId, activeWorkspaceId, activeWorkspaceRoot, agentTypeOf, runningTurnId, runningTurns, sessionKey } from "./state";

export interface SessionPermissionState {
  /** The session's own choice; `null` follows the default. */
  mode: PermissionMode | null;
  /** The running turn's one-off override, when there is one. */
  turnMode: PermissionMode | null;
}

// A new connection owns a fresh set of session selectors. A refused read only
// hides the selector for that device/session, including after a pane swap.
const permissionCache = computed(() => ({
  connection: backendConnection(),
  modes: signal<Record<string, SessionPermissionState | null>>({}),
  reads: new Map<string, symbol>(),
}));

interface PermissionScope {
  deviceId?: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  turnId?: string | null;
}

function sessionPermissionState(sessionId: string | null, deviceId = activeSessionDevice()) {
  return sessionId ? permissionCache().modes()[sessionKey(sessionId, deviceId)] : undefined;
}

export function permissionModeSupported(sessionId: string | null, deviceId?: string): boolean {
  return !!sessionId && sessionPermissionState(sessionId, deviceId) !== null;
}

export const permissionModeNotice = signal("");
export const permissionModePickerOpen = signal(false);

function modeOf(value: unknown): PermissionMode | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "ask") return "ask";
  if (normalized === "auto" || normalized === "auto_approve" || normalized === "autoapprove") return "auto";
  if (normalized === "full_access" || normalized === "fullaccess") return "full_access";
  return null;
}

function adopt(cache: ReturnType<typeof permissionCache>, key: string, reply: unknown): void {
  const record = (reply && typeof reply === "object" ? reply : {}) as Record<string, unknown>;
  const mode = modeOf(record.mode);
  const turnMode = modeOf(record.turnMode ?? record.turn_mode);
  cache.modes.update(current => {
    const prev = current[key];
    if (prev && prev.mode === mode && prev.turnMode === turnMode) return current;
    return setBoundedRecord(current, key, { mode, turnMode });
  });
}

function scope(options?: PermissionScope): Record<string, unknown> {
  const workspaceId = options?.workspaceId !== undefined ? options.workspaceId : activeWorkspaceId();
  const workspacePath = options?.workspacePath !== undefined ? options.workspacePath : activeWorkspaceRoot();
  return {
    // The composer addresses one open session, which can be a hidden agent or BTW child.
    includeInternal: true,
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspacePath ? { workspacePath } : {}),
  };
}

export async function loadSessionPermissionMode(
  sessionId: string | null,
  options?: PermissionScope,
): Promise<void> {
  if (!sessionId) return;
  const device = options?.deviceId ?? activeSessionDevice();
  const key = sessionKey(sessionId, device);
  const cache = permissionCache();
  const read = Symbol();
  cache.reads.set(key, read);
  ensurePermissions();
  try {
    const turnId = options?.turnId !== undefined ? options.turnId : runningTurnId();
    const reply = await invokeCommand<unknown>("get_session_permission_mode", {
      sessionId,
      ...(turnId ? { turnId } : {}),
      ...scope(options),
    }, { target: device });
    if (cache.reads.get(key) === read) adopt(cache, key, reply);
  } catch {
    if (cache.reads.get(key) === read) cache.modes.update(current => setBoundedRecord(current, key, null));
  } finally {
    if (cache.reads.get(key) === read) cache.reads.delete(key);
  }
}

/** The mode the next tool call of a session runs under. */
export function effectivePermissionMode(sessionId: string | null, deviceId?: string): PermissionMode {
  const state = sessionPermissionState(sessionId, deviceId);
  return state?.turnMode ?? state?.mode ?? permissionMode() ?? "ask";
}

/** Whether the session follows the user-level default rather than its own choice. */
export function followsDefaultMode(sessionId: string | null, deviceId?: string): boolean {
  const state = sessionPermissionState(sessionId, deviceId);
  return !state?.mode && !state?.turnMode;
}

export async function chooseSessionPermissionMode(
  mode: PermissionMode | null,
  options?: PermissionScope & { sessionId?: string | null },
): Promise<void> {
  const sessionId = options?.sessionId !== undefined ? options.sessionId : activeSessionId();
  if (!sessionId) return;
  permissionModePickerOpen.set(false);
  permissionModeNotice.set("");
  const turnId = options?.turnId !== undefined ? options.turnId : runningTurnId();
  const device = options?.deviceId ?? activeSessionDevice();
  const key = sessionKey(sessionId, device);
  const cache = permissionCache();
  const request = { sessionId, mode, ...(turnId ? { turnId } : {}), ...scope(options) };
  const route = { target: device };
  try {
    const reply = await invokeCommand("update_session_permission_mode", request, route);
    cache.reads.delete(key);
    adopt(cache, key, reply);
    if (turnId && backendConnection() === cache.connection) {
      const active = await invokeCommand("update_active_turn_permission_mode", request, route);
      cache.reads.delete(key);
      adopt(cache, key, active);
    }
  } catch (error) {
    permissionModeNotice.set(
      tr("chat.permissionMode.notSaved", { reason: error instanceof Error ? error.message : String(error) }),
    );
  }
}

const MAX_TRACKED_CONTEXT_SESSIONS = 128;

function setBoundedRecord<T>(current: Record<string, T>, key: string, value: T, max = MAX_TRACKED_CONTEXT_SESSIONS): Record<string, T> {
  if (current[key] === value) return current;
  const keys = Object.keys(current);
  if (keys.length >= max && !(key in current)) {
    const trimmed = Object.fromEntries(keys.slice(keys.length - max + 1).map(k => [k, current[k]!]));
    return { ...trimmed, [key]: value };
  }
  return { ...current, [key]: value };
}

/** Device/session key → the last context reading its owner sent. */
export const contextUsage = signal<Record<string, TranscriptContextUsage>>({});

function num(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

let subscribed = false;

export function subscribeContextUsage(): void {
  if (subscribed) return;
  subscribed = true;
  listenEvent<Record<string, unknown>>("agentic://token-usage-updated", (payload, meta) => {
    if (!payload) return;
    const sessionId = String(payload.sessionId ?? payload.session_id ?? "");
    if (!sessionId) return;
    const used = num(payload, "inputTokens", "input_tokens");
    if (used === undefined) return;
    const max = num(payload, "maxContextTokens", "max_context_tokens") ?? null;
    const key = sessionKey(sessionId, meta.origin);
    contextUsage.update(current => {
      const prev = current[key];
      if (prev && prev.used === used && prev.max === max) return current;
      return setBoundedRecord(current, key, { used, max });
    });
  });
  listenEvent<Record<string, unknown>>("agentic://acp-context-usage-updated", (payload, meta) => {
    if (!payload) return;
    const sessionId = String(payload.sessionId ?? payload.session_id ?? "");
    const used = num(payload, "used");
    if (!sessionId || used === undefined) return;
    const size = num(payload, "size");
    const max = size && size > 0 ? size : null;
    const key = sessionKey(sessionId, meta.origin);
    const owner = acpClientIdOf(agentTypeOf(sessionId, meta.origin));
    const running = runningTurns()[key];
    if (owner && payload.clientId && payload.clientId !== owner) return;
    if (running && payload.turnId && payload.turnId !== running) return;
    contextUsage.update(current => {
      const prev = current[key];
      if (prev && prev.used === used && prev.max === max) return current;
      return setBoundedRecord(current, key, { used, max });
    });
  });
}

/** A delayed transcript read must never replace a live measurement received during the read. */
export function restoreContextUsage(
  key: string,
  persisted: TranscriptContextUsage | undefined,
  atReadStart: TranscriptContextUsage | undefined,
): void {
  if (persisted && contextUsage()[key] === atReadStart) {
    contextUsage.update(current => {
      const prev = current[key];
      if (prev && prev.used === persisted.used && prev.max === persisted.max) return current;
      return setBoundedRecord(current, key, persisted);
    });
  }
}

/** Prompt composition breakdown returned by `get_session_usage_report` (`UsageContextBreakdown`). */
export interface ContextCompositionBreakdown {
  systemPrompt: number;
  toolDefinitions: number;
  rules: number;
  skills: number;
  mcpTools: number;
  subagentDefinitions: number;
  summarizedConversation: number;
  conversation: number;
  contextWindow?: number | null;
}

export interface ContextCompositionState {
  sessionKey: string | null;
  loading: boolean;
  breakdown: ContextCompositionBreakdown | null;
  unavailableReason: string | null;
}

const EMPTY_COMPOSITION_STATE: ContextCompositionState = {
  sessionKey: null,
  loading: false,
  breakdown: null,
  unavailableReason: null,
};

export const contextCompositionState = signal<ContextCompositionState>(EMPTY_COMPOSITION_STATE);
let contextCompositionSeq = 0;

function nonNegInt(record: Record<string, unknown>, ...keys: string[]): number {
  const value = num(record, ...keys);
  return value !== undefined && value > 0 ? Math.round(value) : 0;
}

function parseCompositionBreakdown(raw: unknown): ContextCompositionBreakdown | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const breakdown: ContextCompositionBreakdown = {
    systemPrompt: nonNegInt(record, "systemPrompt", "system_prompt"),
    toolDefinitions: nonNegInt(record, "toolDefinitions", "tool_definitions"),
    rules: nonNegInt(record, "rules"),
    skills: nonNegInt(record, "skills"),
    mcpTools: nonNegInt(record, "mcpTools", "mcp_tools"),
    subagentDefinitions: nonNegInt(record, "subagentDefinitions", "subagent_definitions"),
    summarizedConversation: nonNegInt(record, "summarizedConversation", "summarized_conversation"),
    conversation: nonNegInt(record, "conversation"),
    contextWindow: num(record, "contextWindow", "context_window") ?? null,
  };
  const total =
    breakdown.systemPrompt +
    breakdown.toolDefinitions +
    breakdown.rules +
    breakdown.skills +
    breakdown.mcpTools +
    breakdown.subagentDefinitions +
    breakdown.summarizedConversation +
    breakdown.conversation;
  return total > 0 ? breakdown : null;
}

export function clearContextComposition(): void {
  ++contextCompositionSeq;
  contextCompositionState.set(EMPTY_COMPOSITION_STATE);
}

/**
 * Fetches the host-computed current context composition (`context_only: true`,
 * skipping cumulative accounting) when opening the composer context popover.
 * Gracefully returns `breakdown: null` on older hosts or ACP sessions.
 */
export async function loadContextComposition(
  request: {
    session_id: string;
    workspace_id?: string;
    workspace_path: string;
    remote_connection_id?: string;
    remote_ssh_host?: string;
  },
  route?: InvokeCommandOptions,
): Promise<void> {
  const key = sessionKey(request.session_id, route?.target ?? undefined);
  const seq = ++contextCompositionSeq;
  contextCompositionState.set({ sessionKey: key, loading: true, breakdown: null, unavailableReason: null });
  try {
    const report = await invokeCommand<Record<string, unknown>>(
      "get_session_usage_report",
      {
        ...request,
        context_estimate: { includeContents: false, contextOnly: true },
      },
      route,
    );
    if (seq !== contextCompositionSeq) return;
    const estimate =
      report && typeof report === "object"
        ? ((report.contextEstimate ?? report.context_estimate) as Record<string, unknown> | undefined)
        : undefined;
    const breakdown =
      parseCompositionBreakdown(estimate?.composition) ??
      parseCompositionBreakdown(report?.context);
    const unavailableReason =
      !breakdown && typeof (estimate?.unavailableReason ?? estimate?.unavailable_reason) === "string"
        ? String(estimate?.unavailableReason ?? estimate?.unavailable_reason)
        : null;
    contextCompositionState.set({ sessionKey: key, loading: false, breakdown, unavailableReason });
  } catch {
    if (seq !== contextCompositionSeq) return;
    contextCompositionState.set({ sessionKey: key, loading: false, breakdown: null, unavailableReason: null });
  }
}

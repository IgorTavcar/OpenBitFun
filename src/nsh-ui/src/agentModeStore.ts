// The agent a session runs as: one of the four built-in execution profiles, or an
// agent the host configured itself, external ACP agents included.
//
// The host owns all of it. `get_session_mode_catalog` answers the entries in the
// order every composer draws them (profiles first, retired and assistant-only ids
// left out, aliases resolved), which modes can be bound to the session and
// the default for new sessions from `app.flow_chat`. `update_session_mode`
// refuses to rebind a started session (`session_mode_locked`) and records the pick
// as `last_mode_id`. An ACP recipient for the next message is staged separately
// in acpSessionStore and only takes effect when the host admits that turn.

import { computed, signal } from "nsh";
import {
  getSessionModeCatalog,
  updateSessionMode,
  type SessionModeCatalogEntry,
  type WorkspaceRecord,
} from "./api";
import { currentLocale, tr } from "./i18n";
import { acpClientIdOf, isAcpAgentType } from "./shared/acpIdentity";
import { isAssistantWorkspace } from "./shared/workspaceUtils";
import {
  DEFAULT_AGENT_TYPE,
  activeSession,
  activeSessionId,
  activeSessionDevice,
  activeSessionKey,
  activeWorkspace,
  activeWorkspaceId,
  activeWorkspaceKey,
  activeWorkspaceRoot,
  agentTypeOf,
  chosenAgentType,
  onSessionSwitch,
  onWorkspaceChanged,
  pendingTurnState,
  runningTurnId,
  runStep,
  sessionAgentTypes,
  sessionKey,
  sessionStarted,
  sessionTurns,
  sessions,
  workspaces,
} from "./state";

export interface AgentChoice {
  id: string;
  label: string;
  description: string;
  /** One of the four built-in profiles rather than a configured or external agent. */
  profile: boolean;
  /** Whether the open session can be bound to this agent now (host decision). */
  switchable: boolean;
  /** `"acp"` for external ACP agents; `"native"` or undefined for built-in/native agents. */
  runtimeKind?: "native" | "acp" | (string & {});
  /** Underlying ACP client id (e.g. `"claude-code"`) when `runtimeKind === "acp"`. */
  clientId?: string;
  /** Host readiness for external agents (`"ready"`, `"needs_setup"`, `"unavailable"`). */
  availability?: "ready" | "needs_setup" | "unavailable" | (string & {});
  /** Short host-supplied status hint (e.g. `"running"` or missing binary note). */
  statusHint?: string;
}

export { acpClientIdOf, isAcpAgentType };

export function acpClientIdForExternalEcosystem(ecosystemId: string | null | undefined): string | null {
  switch ((ecosystemId ?? "").trim().toLowerCase()) {
    case "codex": return "codex";
    case "claude-code": return "claude-code";
    case "opencode": return "opencode";
    case "pi": return "pi";
    case "deepseek-harness": return "dsh";
    default: return null;
  }
}

export function readyAcpChoiceForEcosystem(ecosystemId: string | null | undefined): AgentChoice | null {
  const clientId = acpClientIdForExternalEcosystem(ecosystemId);
  if (!clientId) return null;
  return agentExternalChoices().find(choice =>
    (choice.clientId ?? acpClientIdOf(choice.id))?.toLowerCase() === clientId &&
    choice.availability !== "needs_setup" &&
    choice.availability !== "unavailable",
  ) ?? null;
}

export const agentChoices = signal<AgentChoice[]>([]);
/** Whether the host answered the catalogue; a host without the command keeps this false. */
export const agentCatalogAnswered = signal(false);
export const agentCatalogNotice = signal("");
export const agentPickerOpen = signal(false);
export const agentNotice = signal("");
const catalogSession = signal<{ key: string; started: boolean } | null>(null);

/** Read-only/writable mode catalog per target (`<deviceId>\0<workspaceId>\0<sessionId>`) for non-primary panes. */
export const secondaryAgentChoices = signal<AgentChoice[]>([]);
export const secondaryAgentCatalogNotice = signal("");
const targetCatalogs = signal<Record<string, { choices: AgentChoice[]; started?: boolean; answered: boolean; notice: string }>>({});
let secondaryCatalogKey: string | null = null;
let secondaryCatalogGeneration = 0;

export interface AgentModeTarget {
  workspaceId: string;
  workspacePath?: string;
  sessionId?: string | null;
  deviceId?: string;
}

function targetCatalogKeyOf(target: Pick<AgentModeTarget, "workspaceId" | "sessionId" | "deviceId">): string {
  return `${target.deviceId ?? ""}\u0000${target.workspaceId}\u0000${target.sessionId ?? ""}`;
}

export function agentCatalogForTarget(target: Pick<AgentModeTarget, "workspaceId" | "sessionId" | "deviceId"> | null) {
  if (!target?.workspaceId) return null;
  return targetCatalogs()[targetCatalogKeyOf(target)] ?? null;
}

export function isSessionAgentLocked(options: {
  sessionId: string | null;
  deviceId?: string;
  workspaceId?: string | null;
  hasPendingOrRunning: boolean;
  turnsCount: number;
  messageCount?: number;
  isPrimary?: boolean;
}): boolean {
  const { sessionId, deviceId, workspaceId, hasPendingOrRunning, turnsCount, messageCount, isPrimary } = options;
  if (sessionId) {
    if (hasPendingOrRunning || turnsCount > 0) return true;
    const key = sessionKey(sessionId, deviceId);
    const primaryCatalog = catalogSession();
    const targetCatalog = workspaceId
      ? targetCatalogs()[targetCatalogKeyOf({ workspaceId, sessionId, deviceId })]
      : undefined;
    const started = primaryCatalog?.key === key
      ? primaryCatalog.started
      : targetCatalog?.started;
    if (started || (messageCount ?? 0) > 0) return true;
    // A metadata-only session stays locked until the host confirms it is empty.
    if (started === undefined && messageCount === undefined) return true;
  }
  const targetCatalog = !isPrimary && workspaceId
    ? targetCatalogs()[targetCatalogKeyOf({ workspaceId, sessionId, deviceId })]
    : undefined;
  const answered = targetCatalog ? targetCatalog.answered : agentCatalogAnswered();
  if (!answered) return false;
  const choices = targetCatalog ? targetCatalog.choices : agentChoices();
  if (choices.length !== 1) return false;
  return agentIdsMatch(agentTypeOf(sessionId, deviceId), choices[0]!.id);
}

export function partitionAgentChoices(choices: readonly AgentChoice[]): {
  profiles: AgentChoice[];
  external: AgentChoice[];
  builtinAgents: AgentChoice[];
} {
  const profiles: AgentChoice[] = [];
  const external: AgentChoice[] = [];
  const builtinAgents: AgentChoice[] = [];
  for (const choice of choices) {
    if (choice.profile) {
      profiles.push(choice);
    } else if (choice.runtimeKind === "acp" || isAcpAgentType(choice.id)) {
      external.push(choice);
    } else {
      builtinAgents.push(choice);
    }
  }
  return { profiles, external, builtinAgents };
}

export const agentProfiles = computed<AgentChoice[]>(() =>
  agentChoices().filter(choice => choice.profile));
export const agentExternalChoices = computed<AgentChoice[]>(() =>
  agentChoices().filter(choice => choice.runtimeKind === "acp" || isAcpAgentType(choice.id)));
export const agentAgents = computed<AgentChoice[]>(() =>
  agentChoices().filter(choice => !choice.profile && choice.runtimeKind !== "acp" && !isAcpAgentType(choice.id)));

/**
 * Whether a composer belongs to an Assistant workspace or `Claw` session, where
 * the mode selector is omitted entirely.
 */
export function isAssistantSessionContext(options: {
  workspace?: Pick<WorkspaceRecord, "workspaceKind"> | null;
  sessionId?: string | null;
  deviceId?: string;
  catalogEntries?: readonly AgentChoice[];
  catalogAnswered?: boolean;
}): boolean {
  if (isAssistantWorkspace(options.workspace)) return true;
  if (
    options.catalogAnswered &&
    options.catalogEntries?.length === 1 &&
    agentIdsMatch(options.catalogEntries[0]!.id, "Claw")
  ) {
    return true;
  }
  if (options.sessionId && agentIdsMatch(agentTypeOf(options.sessionId, options.deviceId), "Claw")) {
    return true;
  }
  return false;
}

/** True when the primary composer belongs to an Assistant workspace/session and hides the mode selector. */
export const agentPickerHidden = computed(() =>
  isAssistantSessionContext({
    workspace: activeWorkspace(),
    sessionId: activeSessionId(),
    deviceId: activeSessionDevice(),
    catalogEntries: agentChoices(),
    catalogAnswered: agentCatalogAnswered(),
  }),
);

/** A first turn can arrive after the host answered the mode catalogue. */
export const agentPickerLocked = computed(() => {
  const key = activeSessionKey();
  if (key) {
    if (pendingTurnState() || runningTurnId() || sessionTurns().length > 0) return true;
    const count = activeSession()?.messageCount;
    const catalog = catalogSession();
    const started = catalog?.key === key ? catalog.started : undefined;
    if (started || (count ?? 0) > 0) return true;
    // A metadata-only session stays locked until the host confirms it is empty.
    if (started === undefined && count === undefined) return true;
  }
  if (!agentCatalogAnswered()) return false;
  const choices = agentChoices();
  if (choices.length !== 1) return false;
  return agentIdsMatch(agentTypeOf(activeSessionId()), choices[0].id);
});

/** Two agent ids name the same agent when they differ only by case or spacing. */
export function agentIdsMatch(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

// Older hosts can still report these profile aliases on a persisted session.
function builtinMode(id: string) {
  switch (id.trim().toLowerCase()) {
    case "minimal": return "Minimal";
    case "agentic":
    case "balanced":
    case "standard": return "Standard";
    case "ultra":
    case "ultimate": return "Ultimate";
    case "creative": return "Creative";
    case "deepresearch": return "DeepResearch";
    case "paperwriting": return "PaperWriting";
  }
}

export function agentLabel(agentType: string, hostLabel?: string): string {
  const id = (agentType ?? "").trim() || DEFAULT_AGENT_TYPE;
  const mode = builtinMode(id);
  if (mode && currentLocale() !== "en-US") return tr(`agents.mode${mode}`);
  const fromCatalog = agentChoices().find(choice => agentIdsMatch(choice.id, id))?.label;
  if (hostLabel || fromCatalog) return hostLabel || fromCatalog!;
  if (mode) return tr(`agents.mode${mode}`);
  const acpId = acpClientIdOf(id);
  if (acpId) return acpId;
  return id;
}

/** A saved ACP child may outlive its catalogue entry. Never borrow another device's label. */
export function acpClientLabelOnDevice(clientId: string, deviceId: string): string {
  const id = "acp:" + clientId;
  if (deviceId === activeSessionDevice()) return agentLabel(id);
  const choices = secondaryAgentChoices();
  if (!secondaryCatalogKey?.startsWith(deviceId + "\u0000")) return clientId;
  return choices.find(choice => agentIdsMatch(choice.id, id))?.label || clientId;
}

export function agentDescription(choice: AgentChoice): string {
  const mode = builtinMode(choice.id);
  return mode && (currentLocale() !== "en-US" || !choice.description)
    ? tr(`agents.mode${mode}Desc`)
    : choice.description;
}

function choiceOf(entry: SessionModeCatalogEntry): AgentChoice {
  const acpId = entry.clientId ?? acpClientIdOf(entry.id) ?? undefined;
  return {
    id: entry.id,
    label: entry.label || entry.id,
    description: entry.description ?? "",
    profile: entry.profile === true,
    switchable: entry.switchable !== false,
    runtimeKind: entry.runtimeKind ?? (acpId ? "acp" : undefined),
    clientId: acpId,
    availability: entry.availability,
    statusHint: entry.statusHint,
  };
}

/** The catalogue key the last read answered: workspace and open session. */
let catalogueKey: string | null = null;
let catalogueGeneration = 0;
let inFlightLoad: { key: string; promise: Promise<string | null> } | null = null;
/** The workspace and default mode id answered by the host's last catalogue read. */
let loadedDefaultWorkspaceId: string | null = null;
let loadedDefaultModeId: string | null = null;
/** An explicit pick made with no session open, recorded once a session takes it. */
let pendingModeRecord: string | null = null;

function keyOf(workspaceId: string, sessionId: string | null): string {
  return `${workspaceId}\u0000${sessionId ?? ""}`;
}

/** Returns the active session only when it belongs to `workspaceId`. */
function sessionIdForWorkspace(workspaceId: string): string | null {
  if (activeWorkspaceId() !== workspaceId) return null;
  const sid = activeSessionId();
  if (!sid) return null;
  const row = sessions().find(item => item.sessionId === sid);
  if (row?.workspaceId && row.workspaceId !== workspaceId) return null;
  return sid;
}

/**
 * Reads the catalogue for the open workspace and session. The composer asks on
 * mount and whenever either changes; a repeated call for the same pair is free.
 */
export function ensureAgentModes(): void {
  const workspaceId = activeWorkspaceId();
  if (!workspaceId) return;
  const key = keyOf(workspaceId, sessionIdForWorkspace(workspaceId));
  if (key === catalogueKey || key === inFlightLoad?.key) return;
  void loadAgentModes(workspaceId);
}

/** Re-reads the catalogue, for a host that failed the first time or just changed. */
export function reloadAgentModes(): void {
  catalogueGeneration++;
  catalogueKey = null;
  inFlightLoad = null;
  loadedDefaultWorkspaceId = null;
  loadedDefaultModeId = null;
  secondaryCatalogKey = null;
  agentCatalogNotice.set("");
  ensureAgentModes();
}

/**
 * Returns the host's default agent mode for `workspaceId`, reusing the
 * already-loaded catalogue answer when `workspaceId` is the active workspace
 * and no mode update or reload has invalidated it.
 */
export async function resolveDefaultAgentMode(workspaceId: string): Promise<string | null> {
  if (
    agentCatalogAnswered() &&
    activeWorkspaceId() === workspaceId &&
    loadedDefaultWorkspaceId === workspaceId &&
    loadedDefaultModeId !== null
  ) {
    return loadedDefaultModeId;
  }
  return loadAgentModes(workspaceId);
}

export async function loadAgentModes(workspaceId: string): Promise<string | null> {
  const sessionId = sessionIdForWorkspace(workspaceId);
  const sessionKeyAtRead = activeSessionKey();
  const key = keyOf(workspaceId, sessionId);
  if (inFlightLoad && inFlightLoad.key === key) {
    return inFlightLoad.promise;
  }
  const workspace = activeWorkspaceKey();
  const generation = ++catalogueGeneration;
  const root = workspaces().find(item => item.id === workspaceId)?.rootPath || activeWorkspaceRoot();
  const promise = (async (): Promise<string | null> => {
    try {
      const catalog = await getSessionModeCatalog({
        workspaceId,
        ...(root ? { workspacePath: root } : {}),
        ...(sessionId ? { sessionId } : {}),
      }, { target: workspace?.deviceId });
      // A read for a workspace the user already left must not publish.
      if (activeWorkspaceKey() !== workspace || activeWorkspaceId() !== workspaceId) return null;
      if (generation !== catalogueGeneration || sessionIdForWorkspace(workspaceId) !== sessionId || activeSessionKey() !== sessionKeyAtRead) {
        return catalog.defaultModeId ?? null;
      }
      catalogueKey = key;
      catalogSession.set(sessionKeyAtRead && sessionId && catalog.sessionStarted !== undefined
        ? { key: sessionKeyAtRead, started: catalog.sessionStarted } : null);
      loadedDefaultWorkspaceId = workspaceId;
      loadedDefaultModeId = catalog.defaultModeId ?? null;
      const entries = (catalog.entries ?? []).map(choiceOf);
      agentChoices.set(entries);
      if (
        pendingModeRecord !== null &&
        !entries.some(entry => agentIdsMatch(entry.id, pendingModeRecord!))
      ) {
        pendingModeRecord = null;
      }
      // Sync the default whenever no session is open without a valid draft pick,
      // or whenever the previously chosen agent is not in this workspace's catalog
      // (for example switching between a project workspace and an Assistant workspace).
      if (catalog.defaultModeId) {
        const chosenInCatalog = entries.some(entry => agentIdsMatch(entry.id, chosenAgentType()));
        if ((!sessionId && pendingModeRecord === null) || (entries.length > 0 && !chosenInCatalog)) {
          chosenAgentType.set(catalog.defaultModeId);
        }
      }
      agentCatalogAnswered.set(true);
      agentCatalogNotice.set("");
      return catalog.defaultModeId ?? null;
    } catch (error) {
      if (generation !== catalogueGeneration || activeWorkspaceKey() !== workspace || activeWorkspaceId() !== workspaceId) return null;
      if (sessionIdForWorkspace(workspaceId) !== sessionId || activeSessionKey() !== sessionKeyAtRead) return null;
      catalogueKey = key;
      loadedDefaultWorkspaceId = null;
      loadedDefaultModeId = null;
      agentChoices.set([]);
      catalogSession.set(null);
      agentCatalogAnswered.set(false);
      agentCatalogNotice.set(
        tr("sessions.agentCatalogUnavailable", { error: error instanceof Error ? error.message : String(error) }),
      );
      return null;
    } finally {
      if (generation === catalogueGeneration) inFlightLoad = null;
    }
  })();
  inFlightLoad = { key, promise };
  return promise;
}

export async function loadAgentModesForTarget(target: AgentModeTarget, options?: { force?: boolean }): Promise<void> {
  const key = targetCatalogKeyOf(target);
  const existing = targetCatalogs()[key];
  if (!options?.force && existing?.answered) {
    secondaryCatalogKey = key;
    secondaryAgentChoices.set(existing.choices);
    secondaryAgentCatalogNotice.set(existing.notice);
    return;
  }
  const generation = ++secondaryCatalogGeneration;
  secondaryAgentCatalogNotice.set("");
  if (key !== secondaryCatalogKey) secondaryAgentChoices.set([]);
  try {
    const catalog = await getSessionModeCatalog(
      {
        workspaceId: target.workspaceId,
        ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      },
      target.deviceId ? { target: target.deviceId } : undefined,
    );
    if (generation !== secondaryCatalogGeneration) return;
    secondaryCatalogKey = key;
    const entries = (catalog.entries ?? []).map(choiceOf);
    secondaryAgentChoices.set(entries);
    secondaryAgentCatalogNotice.set("");
    targetCatalogs.update(current => ({
      ...current,
      [key]: { choices: entries, started: catalog.sessionStarted, answered: true, notice: "" },
    }));
  } catch (error) {
    if (generation !== secondaryCatalogGeneration) return;
    secondaryCatalogKey = null;
    secondaryAgentChoices.set([]);
    const notice = tr("sessions.agentCatalogUnavailable", { error: error instanceof Error ? error.message : String(error) });
    secondaryAgentCatalogNotice.set(notice);
    targetCatalogs.update(current => ({
      ...current,
      [key]: { choices: [], answered: false, notice },
    }));
  }
}

export function reloadAgentModesForTarget(target: AgentModeTarget): void {
  void loadAgentModesForTarget(target, { force: true });
}

/** Kept for callers that read the preference; the catalogue now carries the default. */
export async function loadAgentPreference(): Promise<void> {
  reloadAgentModes();
}

/** Apply a draft choice or bind a switchable mode to the given (or active) empty session. */
export async function chooseAgentMode(
  modeId: string,
  target?: {
    sessionId?: string | null;
    deviceId?: string;
    workspaceId?: string | null;
    workspacePath?: string;
    locked?: boolean;
  },
): Promise<void> {
  const id = modeId.trim();
  const locked = target?.locked !== undefined ? target.locked : agentPickerLocked();
  if (!id || locked) return;
  agentPickerOpen.set(false);
  agentNotice.set("");
  const sessionId = target ? (target.sessionId ?? null) : activeSessionId();
  if (!sessionId) {
    // A draft choice; the host records it when a session is created with it.
    chosenAgentType.set(id);
    pendingModeRecord = id;
    return;
  }
  const device = target?.deviceId !== undefined ? target.deviceId : activeSessionDevice();
  if (agentIdsMatch(agentTypeOf(sessionId, device), id)) return;
  const targetCatalog = target?.workspaceId
    ? targetCatalogs()[targetCatalogKeyOf({ workspaceId: target.workspaceId, sessionId, deviceId: device })]
    : undefined;
  const choices = targetCatalog?.answered ? targetCatalog.choices : agentChoices();
  const choice = choices.find(entry => agentIdsMatch(entry.id, id));
  if (choice?.switchable === false) return;
  await bindSessionAgent(sessionId, id, {
    deviceId: device,
    workspaceId: target?.workspaceId,
    workspacePath: target?.workspacePath,
  });
}

async function bindSessionAgent(
  sessionId: string,
  modeId: string,
  target?: { deviceId?: string; workspaceId?: string | null; workspacePath?: string },
): Promise<boolean> {
  const device = target?.deviceId !== undefined ? target.deviceId : activeSessionDevice();
  const workspaceId =
    target?.workspaceId ||
    sessions().find(row => row.sessionId === sessionId)?.workspaceId ||
    activeWorkspaceId();
  const workspace = activeWorkspaceKey();
  const key = sessionKey(sessionId, device);
  let bound = false;
  await runStep(async () => {
    try {
      await updateSessionMode({
        sessionId,
        modeId,
        ...(workspaceId ? { workspaceId } : {}),
        ...(target?.workspacePath ? { workspacePath: target.workspacePath } : {}),
        includeInternal: false,
      }, { target: device });
      sessionAgentTypes.update(current => ({ ...current, [key]: modeId }));
      bound = true;
      if (activeWorkspaceKey() === workspace && (!device || workspace?.deviceId === device)) {
        sessions.update(current =>
          current.map(row => (row.sessionId === sessionId ? { ...row, agentType: modeId } : row)));
      }
      if (activeSessionKey() === key) chosenAgentType.set(modeId);
      // The host may have advanced last_mode_id. A pending catalogue read predates the write.
      loadedDefaultWorkspaceId = null;
      loadedDefaultModeId = null;
      if (inFlightLoad) reloadAgentModes();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("session_mode_locked")) {
        // Another client may have started the session since the catalogue read.
        if (workspaceId && (sessionId !== activeSessionId() || device !== activeSessionDevice() || workspaceId !== activeWorkspaceId())) {
          reloadAgentModesForTarget({ workspaceId, workspacePath: target?.workspacePath, sessionId, deviceId: device });
        } else {
          reloadAgentModes();
        }
        return;
      }
      agentNotice.set(message);
    }
  });
  return bound;
}

// A session created from an explicit pick binds that agent through the host,
// which records it as the next default (`last_mode_id`) for every client.
onSessionSwitch((phase, sessionId) => {
  if (phase !== "enter" || !sessionId || !pendingModeRecord) return;
  const id = pendingModeRecord;
  if (!agentIdsMatch(agentTypeOf(sessionId), id) || sessionStarted(sessionId)) return;
  pendingModeRecord = null;
  void bindSessionAgent(sessionId, id);
});

// Clear the previous workspace's mode catalogue immediately on workspace/device
// switch so project modes never linger or open while an Assistant (or remote
// device) catalogue is still loading.
onWorkspaceChanged(() => {
  catalogueGeneration++;
  catalogueKey = null;
  inFlightLoad = null;
  loadedDefaultWorkspaceId = null;
  loadedDefaultModeId = null;
  pendingModeRecord = null;
  agentChoices.set([]);
  agentCatalogAnswered.set(false);
  agentCatalogNotice.set("");
  agentPickerOpen.set(false);
  agentNotice.set("");
  catalogSession.set(null);
});

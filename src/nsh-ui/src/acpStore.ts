// External agents (ACP clients): the CLIs OpenBitFun can drive over the Agent
// Client Protocol, and the stored document that configures them.
//
// The desktop page is a large surface — a local registry, a per-SSH-host
// registry, install flows, requirement probes and a JSON editor. This surface
// keeps the parts that need no remote host: the client list, the requirement
// probe that tells a user why a client cannot run, stop/install for one client,
// and the whole stored document (which is where a client this surface does not
// draw is still edited). Per-connection install state is not drawn; the probe
// and the list report this machine only.

import { tr } from "./i18n";
import { computed, signal } from "nsh";
import { fleetActive, invokeCommand, invokeRawCommand } from "./bridge";
import { reloadAgentModes } from "./agentModeStore";
import { refreshFleetNavigator } from "./fleetStore";
import { errorText, invokeSettingsMutation, isMissingCommand } from "./settingsMutations";
import { errorMessageOf } from "./shared/errorUtils";
import {
  activeSessionId,
  activeWorkspaceId,
  clearActiveSessionSelection,
  deviceContext,
  sessions,
} from "./state";

/** One client, as `get_acp_clients` reports it. */
export interface AcpClient {
  id: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  /** The host owns this entry and refuses to let a surface remove it. */
  readonly: boolean;
  status: string;
  permissionMode: string;
  toolName: string;
  sessionCount: number;
}

/** One requirement item a probe checked: the CLI, or the adapter it needs. */
export interface AcpRequirement {
  name: string;
  installed: boolean;
  version: string;
  path: string;
  error: string;
}

/** What a probe reported for one client. */
export interface AcpProbe {
  presetName: string;
  cliInstallable: boolean;
  id: string;
  tool: AcpRequirement | null;
  adapter: AcpRequirement | null;
  runnable: boolean;
  notes: string[];
}

export const acpClients = signal<AcpClient[]>([]);
export const acpProbes = signal<Record<string, AcpProbe>>({});
export const availableAcpPresets = computed(() => {
  const configured = new Set(acpClients().map(client => client.id));
  return Object.values(acpProbes()).filter(probe => probe.presetName && !configured.has(probe.id));
});
export const acpSupported = signal<boolean | null>(null);
export const acpListError = signal("");
export const acpNotice = signal("");
export const acpBusy = signal("");
export const acpProbing = signal(false);
/** The stored document, read on demand for the JSON editor. */
export const acpJsonText = signal("");
export const acpJsonOpen = signal(false);
export const acpJsonNotice = signal("");
export const acpJsonDirty = signal(false);

export const acpJsonReady = signal(false);
export const acpJsonSaving = signal(false);
export const canSaveAcpJson = computed(() =>
  acpJsonReady() && acpJsonDirty() && !acpJsonSaving());

let listRead = 0;
let probeRead = 0;
let editorGeneration = 0;
let editorDevice = "";

function readString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

function readClient(entry: unknown): AcpClient | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const id = readString(record, ["id", "clientId", "client_id"]);
  if (!id) return null;
  return {
    id,
    name: readString(record, ["name", "displayName", "display_name"]) || id,
    command: readString(record, ["command"]),
    args: Array.isArray(record.args) ? record.args.filter(value => typeof value === "string") : [],
    enabled: record.enabled === true,
    readonly: record.readonly === true,
    status: readString(record, ["status"]) || "stopped",
    permissionMode: readString(record, ["permissionMode", "permission_mode"]),
    toolName: readString(record, ["toolName", "tool_name"]),
    sessionCount: typeof record.sessionCount === "number" ? record.sessionCount : 0,
  };
}

function readRequirement(value: unknown): AcpRequirement | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  return {
    name: readString(record, ["name"]),
    installed: record.installed === true,
    version: readString(record, ["version"]),
    path: readString(record, ["path"]),
    error: readString(record, ["error"]),
  };
}

function readProbe(entry: unknown): AcpProbe | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const id = readString(record, ["id", "clientId", "client_id"]);
  if (!id) return null;
  return {
    id,
    presetName: readString(record, ["presetName"]),
    cliInstallable: record.cliInstallable === true,
    tool: readRequirement(record.tool),
    adapter: readRequirement(record.adapter),
    runnable: record.runnable === true,
    notes: Array.isArray(record.notes) ? record.notes.filter(value => typeof value === "string") : [],
  };
}

/** The settings page is keyed by device. Re-read on every visit. */
export function enterAcpSettings(): void {
  closeAcpJson();
  acpClients.set([]);
  acpProbes.set({});
  acpSupported.set(null);
  acpNotice.set("");
  acpBusy.set("");
  void loadAcpClients();
  void probeAcpClients();
}

export async function loadAcpClients(): Promise<void> {
  const read = ++listRead;
  const device = deviceContext();
  const current = () => read === listRead && device === deviceContext();
  acpListError.set("");
  try {
    const rows = await invokeCommand<unknown[]>("get_acp_clients", undefined, { target: device });
    if (!current()) return;
    acpClients.set(rows.map(readClient).filter((client): client is AcpClient => client !== null));
    acpSupported.set(true);
  } catch (error) {
    if (!current()) return;
    if (isMissingCommand(error, "get_acp_clients") || /ACP client service not initialized/i.test(errorText(error))) {
      acpSupported.set(false);
    } else {
      acpListError.set(errorText(error));
    }
  }
}

/**
 * Asks the host why each client can or cannot run. `force` re-probes instead of
 * reading the host's cache; the button that says so is the only caller that
 * passes it.
 */
export async function probeAcpClients(force = false): Promise<void> {
  const read = ++probeRead;
  const device = deviceContext();
  const current = () => read === probeRead && device === deviceContext();
  acpProbing.set(true);
  try {
    const rows = await invokeCommand<unknown>("probe_acp_client_requirements", {
      ...(force ? { forceRefresh: true } : {}),
    }, { target: device });
    const list = Array.isArray(rows) ? rows : [];
    const byId: Record<string, AcpProbe> = {};
    for (const entry of list) {
      const probe = readProbe(entry);
      if (probe) byId[probe.id] = probe;
    }
    if (current()) acpProbes.set(byId);
  } catch (error) {
    if (!current()) return;
    acpProbes.set({});
    acpNotice.set(errorText(error));
  } finally {
    if (current()) acpProbing.set(false);
  }
}

/** Reads the stored document for the JSON editor. */
export async function openAcpJson(): Promise<void> {
  if (acpJsonOpen()) return;
  const generation = ++editorGeneration;
  editorDevice = deviceContext();
  acpJsonOpen.set(true);
  try {
    const text = await invokeCommand<string>("load_acp_json_config", undefined, { target: editorDevice });
    if (generation !== editorGeneration || editorDevice !== deviceContext()) return;
    acpJsonText.set(text);
    acpJsonReady.set(true);
  } catch (error) {
    if (generation === editorGeneration) acpJsonNotice.set(errorText(error));
  }
}

export function closeAcpJson(): void {
  ++editorGeneration;
  acpJsonOpen.set(false);
  acpJsonReady.set(false);
  acpJsonSaving.set(false);
  acpJsonDirty.set(false);
  acpJsonNotice.set("");
  acpJsonText.set("");
}

export const ACP_PERMISSION_MODES = ["ask", "allow_once", "reject_once"] as const;

/**
 * Sets one configured client's permission mode through
 * `set_acp_client_permission_mode`: the host changes that one entry, keeps the
 * rest of the stored document, re-initializes the clients and answers with the
 * client list. A host without the command says it needs an update; the JSON
 * editor below stays available for it.
 */
export async function setAcpPermissionMode(clientId: string, mode: string): Promise<void> {
  if (acpBusy()) return;
  const device = deviceContext();
  acpBusy.set(clientId);
  acpNotice.set("");
  try {
    await invokeSettingsMutation("set_acp_client_permission_mode", {
      clientId,
      permissionMode: mode,
    }, { target: device });
    if (device !== deviceContext()) return;
    await loadAcpClients();
    if (device !== deviceContext()) return;
    acpNotice.set(tr("common.saved"));
  } catch (error) {
    if (device === deviceContext()) acpNotice.set(errorText(error));
  } finally {
    if (device === deviceContext()) acpBusy.set("");
  }
}

export function editAcpJson(text: string): void {
  if (!acpJsonReady() || acpJsonSaving()) return;
  acpJsonText.set(text);
  acpJsonNotice.set("");
  acpJsonDirty.set(true);
}

export async function saveAcpJson(): Promise<boolean> {
  if (!canSaveAcpJson() || editorDevice !== deviceContext()) return false;
  const generation = editorGeneration;
  const device = editorDevice;
  acpJsonSaving.set(true);
  acpJsonNotice.set("");
  try {
    await invokeRawCommand("save_acp_json_config", { jsonConfig: acpJsonText() }, { target: device });
    if (device !== deviceContext()) return true;
    reloadAgentModes();
    void probeAcpClients(true);
    await loadAcpClients();
    if (generation === editorGeneration) closeAcpJson();
    return true;
  } catch (error) {
    if (generation === editorGeneration) acpJsonNotice.set(errorText(error));
    return false;
  } finally {
    if (generation === editorGeneration) acpJsonSaving.set(false);
  }
}

async function clientAction(
  action: "stop_acp_client" | "install_acp_client_cli" | "predownload_acp_client_adapter" | "add_acp_client_preset",
  clientId: string,
  label: string,
): Promise<void> {
  if (acpBusy()) return;
  const device = deviceContext();
  acpBusy.set(clientId);
  acpNotice.set("");
  try {
    await invokeSettingsMutation(action, { clientId }, { target: device });
    if (device !== deviceContext()) return;
    if (
      action === "add_acp_client_preset" ||
      action === "install_acp_client_cli" ||
      action === "predownload_acp_client_adapter"
    ) {
      reloadAgentModes();
    }
    acpNotice.set(`${label} ${clientId}`);
    await loadAcpClients();
    if (device === deviceContext()) await probeAcpClients(true);
    if (device === deviceContext()) reloadAgentModes();
  } catch (error) {
    if (device === deviceContext()) acpNotice.set(errorText(error));
  } finally {
    if (device === deviceContext()) acpBusy.set("");
  }
}

export async function addAcpPreset(clientId: string): Promise<void> {
  await clientAction("add_acp_client_preset", clientId, tr("settings.acp.presetAdded"));
}

export async function downloadAcpAdapter(clientId: string): Promise<void> {
  await clientAction("predownload_acp_client_adapter", clientId, tr("settings.acp.adapterReady"));
}

/** Stops a running client process. */
export async function stopAcpClient(clientId: string): Promise<void> {
  await clientAction("stop_acp_client", clientId, tr("settings.acp.stopped"));
}

/** Installs one client's CLI through the host's package manager. */
export async function installAcpClient(clientId: string): Promise<void> {
  await clientAction("install_acp_client_cli", clientId, tr("settings.acp.installed"));
}

function missingRequirements(probe: AcpProbe): string[] {
  const missing: string[] = [];
  if (probe.tool && !probe.tool.installed) missing.push(probe.tool.name || "CLI");
  if (probe.adapter && !probe.adapter.installed) missing.push(probe.adapter.name || tr("settings.acp.adapter"));
  return missing;
}

/** The one-line state a row shows: a running client, or why it cannot run. */
export function acpRowStatus(client: AcpClient): string {
  if (client.status === "running") return tr("common.running");
  if (client.status === "starting") return tr("settings.acp.starting");
  if (client.status === "failed" || client.status === "error") return tr("settings.acp.unavailable");
  const probe = acpProbes()[client.id];
  if (!probe) return !client.enabled ? tr("common.disabled") : client.command ? tr("common.enabled") : tr("settings.acp.noCommand");
  if (probe.runnable) return tr(client.enabled ? "settings.acp.ready" : "common.disabled");
  const missing = missingRequirements(probe);
  return missing.length > 0
    ? tr("settings.acp.missing", { name: missing.join(", ") })
    : tr("settings.acp.unavailable");
}

/** The one-line availability hint for an unconfigured preset. */
export function acpPresetStatus(probe: AcpProbe): string {
  if (probe.runnable) return tr("settings.acp.presetReady");
  const missing = missingRequirements(probe);
  return missing.length > 0 ? tr("settings.acp.missing", { name: missing.join(", ") }) : "";
}

/** True when `archive_session` reports that a stale ACP session has no persisted metadata. */
export function isSessionMetadataNotFoundError(error: unknown): boolean {
  return /session metadata not found/i.test(errorMessageOf(error));
}

/**
 * Verifies whether a stale ACP session is truly absent on the owning device
 * (`load_persisted_session_metadata`). When confirmed absent, dismisses the
 * ghost row from local session lists and refreshes the fleet navigator.
 * Returns `true` if the stale entry was dismissed.
 */
export async function dismissStaleAcpSessionIfAbsent(
  sessionId: string,
  workspaceId: string = activeWorkspaceId() ?? "",
  deviceId?: string,
): Promise<boolean> {
  if (!sessionId) return false;
  const targetDevice = deviceId ?? deviceContext();
  const route = fleetActive() && targetDevice ? { target: targetDevice } : undefined;
  let confirmedAbsent = false;
  try {
    const metadata = await invokeCommand<unknown>(
      "load_persisted_session_metadata",
      {
        sessionId,
        ...(workspaceId ? { workspaceId } : {}),
      },
      route,
    );
    confirmedAbsent = metadata === null || metadata === undefined;
  } catch (error) {
    if (isSessionMetadataNotFoundError(error) || /not found/i.test(errorMessageOf(error))) {
      confirmedAbsent = true;
    } else {
      return false;
    }
  }
  if (!confirmedAbsent) return false;
  sessions.update(current => current.filter(item => item.sessionId !== sessionId));
  if (activeSessionId() === sessionId) {
    clearActiveSessionSelection();
  }
  if (fleetActive()) {
    void refreshFleetNavigator();
  }
  return true;
}

/**
 * Archives a session on its owning device, cleanly dismissing stale empty ACP
 * entries when `archive_session` fails with `"Session metadata not found"`.
 */
export async function archiveAcpAwareSession(
  sessionId: string,
  workspaceId: string = activeWorkspaceId() ?? "",
  deviceId?: string,
): Promise<"archived" | "dismissed"> {
  const targetDevice = deviceId ?? deviceContext();
  const route = fleetActive() && targetDevice ? { target: targetDevice } : undefined;
  try {
    await invokeCommand<unknown>("archive_session", { sessionId, workspaceId }, route);
    return "archived";
  } catch (error) {
    if (isSessionMetadataNotFoundError(error)) {
      const dismissed = await dismissStaleAcpSessionIfAbsent(sessionId, workspaceId, targetDevice);
      if (dismissed) return "dismissed";
    }
    throw error;
  }
}

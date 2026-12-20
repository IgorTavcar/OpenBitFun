// Account records (wave24-replica): what this device's lists need from the
// account's records beyond settings.
//
// Display only. The backend keeps the account's quick actions, agents,
// skills, routines, MCP server shapes, SSH profiles, memory, desktop
// cards, pets and bot metadata in the account replica (no server keeps them)
// and answers `device_records_overview` with the few facts a list draws: the
// routines that run on another device, and the SSH, MCP and skill market
// entries that still need a secret on this device. When account items land
// on this device the backend sends `account://records-applied {collection}`
// and the surface re-reads what it draws from the host.
//
// A host without the command has no account records: nothing extra draws.

import { computed, signal } from "nsh";
import { invokeCommand, listenEvent } from "./bridge";
import { loadCompanionPets, loadCompanionSettings } from "./companionStore";
import { refreshFleetBots } from "./connectorsStore";
import { tr } from "./i18n";
import { loadMcpDocument, refreshMcpServers } from "./mcpStore";
import { loadQuickActions } from "./quickActionStore";
import { loadSavedConnections } from "./sshRemoteStore";
import { deviceContext } from "./state";

export const RECORDS_APPLIED_EVENT = "account://records-applied";

/** A routine of the account that runs on another device. */
export interface AccountRoutineElsewhere {
  id: string;
  name?: string;
  schedule?: unknown;
  enabled?: boolean;
  targetDeviceId?: string;
  targetDeviceName?: string;
}

/** An account entry that needs a secret on this device. */
export interface AccountNeedsSecret {
  id: string;
  /** What is missing (env or header names; `password` or `key` for SSH). */
  missing?: string[];
}

/** Mirror of the desktop `AccountRecordsOverview` (camelCase). */
export interface AccountRecordsOverview {
  attached?: boolean;
  routinesElsewhere?: AccountRoutineElsewhere[];
  mcpNeedsSecrets?: AccountNeedsSecret[];
  sshNeedsSecrets?: AccountNeedsSecret[];
  skillMarketsNeedToken?: string[];
}

const recordsByDevice = signal<Record<string, AccountRecordsOverview | null>>({});
export const accountRecords = computed(() => recordsByDevice()[deviceContext()] ?? null);

type AppliedListener = (collection: string, origin?: string) => void;
const appliedListeners = new Set<AppliedListener>();

/** Runs `listener` after account items of a collection landed here. */
export function onAccountRecordsApplied(listener: AppliedListener): () => void {
  appliedListeners.add(listener);
  return () => appliedListeners.delete(listener);
}

let subscribed = false;

function subscribe(): void {
  if (subscribed) return;
  subscribed = true;
  listenEvent<{ collection?: unknown }>(RECORDS_APPLIED_EVENT, (payload, meta) => {
    const collection = typeof payload?.collection === "string" ? payload.collection : "";
    for (const listener of appliedListeners) {
      try {
        listener(collection, meta.origin);
      } catch (error) {
        console.warn(`Applying account records failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    void loadAccountRecords(meta.origin || deviceContext());
  });
}

/** Reads the overview (and follows applies once). A host without it draws nothing extra. */
export async function loadAccountRecords(deviceId = deviceContext()): Promise<void> {
  subscribe();
  let records: AccountRecordsOverview | null = null;
  try {
    const overview = await invokeCommand<AccountRecordsOverview>("device_records_overview", {}, { target: deviceId });
    if (overview && typeof overview === "object") records = overview;
  } catch {
    // An older host has no overview.
  }
  recordsByDevice.update(prev => ({ ...prev, [deviceId]: records }));
}

/** The account's routines that run on another device, as the backend lists them. */
export function routinesElsewhere(): AccountRoutineElsewhere[] {
  const list = accountRecords()?.routinesElsewhere;
  return Array.isArray(list) ? list.filter(item => item && typeof item.id === "string") : [];
}

/** "Runs on {device}" for a routine of another device. */
export function routineRunsOnLabel(routine: AccountRoutineElsewhere): string {
  const device = routine.targetDeviceName || routine.targetDeviceId || "";
  return tr("accountRecords.routinesElsewhere.runsOn", { device });
}

function missingFor(list: AccountNeedsSecret[] | undefined, id: string): string[] {
  const entry = (Array.isArray(list) ? list : []).find(item => item?.id === id);
  return Array.isArray(entry?.missing) ? entry!.missing!.map(String) : [];
}

/** The note under an MCP server that still needs a secret here ("" when none). */
export function mcpSecretsNote(serverId: string): string {
  const missing = missingFor(accountRecords()?.mcpNeedsSecrets, serverId);
  return missing.length ? tr("accountRecords.mcp.needsSecret", { names: missing.join(", ") }) : "";
}

/** The note under an SSH profile that still needs its password or key here ("" when none). */
export function sshSecretNote(connectionId: string, deviceId = deviceContext()): string {
  const missing = missingFor(recordsByDevice()[deviceId]?.sshNeedsSecrets, connectionId);
  if (missing.includes("password")) return tr("accountRecords.ssh.needsPassword");
  if (missing.includes("key")) return tr("accountRecords.ssh.needsKey");
  return "";
}

/** What each collection's apply re-reads (cards follow their own event). */
const RELOADERS: Record<string, () => void> = {
  quick_actions: () => void loadQuickActions(),
  pets: () => {
    void loadCompanionSettings();
    void loadCompanionPets();
  },
  "mcp.servers": () => {
    void refreshMcpServers();
    void loadMcpDocument();
  },
  "ssh.profiles": () => void loadSavedConnections(),
  bots: () => void refreshFleetBots(),
};

let initialized = false;

/** Follows applies: re-reads the lists an account apply changed. */
export function initAccountRecords(): void {
  if (initialized) return;
  initialized = true;
  onAccountRecordsApplied(collection => RELOADERS[collection]?.());
  subscribe();
}

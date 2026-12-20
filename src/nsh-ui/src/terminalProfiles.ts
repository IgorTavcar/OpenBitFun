// Saved terminal profiles: a shell plus the command it starts with, kept per
// workspace so the next window can open the same terminal again.
//
// The host owns the list (`terminal.profiles` in its config, keyed by workspace
// id) and its rules: a name is required and unique per workspace, the host
// mints ids, and a workspace keeps at most `maxProfiles`. This surface renders
// what `get_terminal_profiles` / `upsert_terminal_profile` /
// `delete_terminal_profile` answer, so every client of one backend (this
// window, a browser, a phone, a controlling desktop) sees the same list.

import { signal } from "nsh";
import {
  onToolWorkspaceChanged,
  toolDeviceScopeKey,
  toolFleetRoute,
  toolWorkspaceId,
  toolWorkspaceRoot,
} from "./auxScope";
import { invokeCommand } from "./bridge";
import { tr } from "./i18n";

export interface TerminalProfile {
  id: string;
  /** What the profile is called in the list. */
  name: string;
  /** The discovered shell this profile starts, by its own id. */
  shellId: string;
  /** A plain shell type name, for a host that names shells rather than numbering them. */
  shellType: string;
  /** Written into the shell once it is up, without the trailing newline. */
  startupCommand: string;
}

interface HostProfilesAnswer {
  workspaceId?: string;
  profiles?: TerminalProfile[];
  maxProfiles?: number;
  id?: string;
}

export type ProfileNoticeTone = "success" | "neutral" | "warning";

/** Profiles by `<scope>|<workspaceId>`, as the host answered them. */
export const terminalProfiles = signal<Record<string, TerminalProfile[]>>({});
export const profileNotice = signal("");
export const profileNoticeKind = signal<ProfileNoticeTone>("neutral");
/** The profile being edited, or `null` while the list is closed. */
export const profileDraft = signal<TerminalProfile | null>(null);

let workspaceHookBound = false;
const loadsInFlight = new Map<string, Promise<void>>();

function scopeKey(): string {
  return toolDeviceScopeKey();
}

function listKey(workspaceId: string, scope = scopeKey()): string {
  return `${scope}|${workspaceId}`;
}

function setNotice(message: string, tone: ProfileNoticeTone): void {
  profileNotice.set(message);
  profileNoticeKind.set(tone);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

/** The host's rule violations carry a stable code before the colon. */
function hostRuleMessage(error: unknown, name: string): string {
  const raw = errorText(error);
  if (raw.includes("terminal_profile_name_required")) return tr("terminal.profiles.nameRequired");
  if (raw.includes("terminal_profile_name_taken")) return tr("terminal.profiles.nameTaken", { name });
  if (raw.includes("terminal_profile_limit")) {
    const max = /terminal_profile_limit:\s*(\d+)/.exec(raw)?.[1] ?? "20";
    return tr("terminal.profiles.limit", { max });
  }
  return tr("terminal.profiles.failed", { error: raw });
}

function cleanRows(value: unknown): TerminalProfile[] {
  if (!Array.isArray(value)) return [];
  const rows: TerminalProfile[] = [];
  for (const entry of value) {
    const profile = entry as Partial<TerminalProfile>;
    if (typeof profile?.id !== "string" || typeof profile?.name !== "string") continue;
    if (!profile.name.trim()) continue;
    rows.push({
      id: profile.id,
      name: profile.name,
      shellId: typeof profile.shellId === "string" ? profile.shellId : "",
      shellType: typeof profile.shellType === "string" ? profile.shellType : "",
      startupCommand: typeof profile.startupCommand === "string" ? profile.startupCommand : "",
    });
  }
  return rows;
}

function storeAnswer(workspaceId: string, answer: HostProfilesAnswer | null | undefined, scope = scopeKey()): void {
  const key = listKey(answer?.workspaceId || workspaceId, scope);
  const rows = cleanRows(answer?.profiles);
  terminalProfiles.update(current => ({ ...current, [key]: rows }));
}

async function loadFor(workspaceId: string, scope: string, route: ReturnType<typeof toolFleetRoute>): Promise<void> {
  try {
    const answer = await invokeCommand<HostProfilesAnswer>("get_terminal_profiles", { workspaceId }, route);
    storeAnswer(workspaceId, answer, scope);
  } catch (error) {
    setNotice(tr("terminal.profiles.failed", { error: errorText(error) }), "warning");
  }
}

/** Reads the active workspace's profiles from the host (once per workspace and scope). */
export async function loadTerminalProfiles(): Promise<void> {
  if (!workspaceHookBound) {
    workspaceHookBound = true;
    onToolWorkspaceChanged(() => void loadTerminalProfiles());
  }
  const workspaceId = toolWorkspaceId();
  if (!workspaceId) return;
  const scope = scopeKey();
  const route = toolFleetRoute();
  const key = listKey(workspaceId, scope);
  if (terminalProfiles()[key]) return;
  const running = loadsInFlight.get(key);
  if (running) return running;
  const flight = loadFor(workspaceId, scope, route).finally(() => loadsInFlight.delete(key));
  loadsInFlight.set(key, flight);
  return flight;
}

/** The active workspace's profiles, as the host keeps them. */
export function profilesFor(_root: string | null): TerminalProfile[] {
  const workspaceId = toolWorkspaceId();
  if (!workspaceId) return [];
  return terminalProfiles()[listKey(workspaceId)] ?? [];
}

export function openProfileDraft(shellId: string, shellType: string): void {
  const count = profilesFor(toolWorkspaceRoot()).length + 1;
  profileDraft.set({
    id: "",
    name: `Terminal ${count}`,
    shellId,
    shellType,
    startupCommand: "",
  });
  setNotice("", "neutral");
}

export function closeProfileDraft(): void {
  profileDraft.set(null);
}

export function updateProfileDraft(patch: Partial<TerminalProfile>): void {
  profileDraft.update(current => (current ? { ...current, ...patch } : current));
}

export async function saveProfileDraft(): Promise<void> {
  const draft = profileDraft();
  const workspaceId = toolWorkspaceId();
  if (!draft || !workspaceId) return;
  const scope = scopeKey();
  const route = toolFleetRoute();
  const name = draft.name.trim();
  let answer: HostProfilesAnswer;
  try {
    answer = await invokeCommand<HostProfilesAnswer>("upsert_terminal_profile", {
      workspaceId,
      profile: {
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name,
        shellId: draft.shellId,
        shellType: draft.shellType,
        startupCommand: draft.startupCommand,
      },
    }, route);
  } catch (error) {
    setNotice(hostRuleMessage(error, name), "warning");
    return;
  }
  storeAnswer(workspaceId, answer, scope);
  const saved = profilesFor(toolWorkspaceRoot()).find(profile => profile.id === answer?.id);
  // The panel stays open so the list and the confirmation are both readable; the
  // form is cleared for the next profile.
  profileDraft.set({
    id: "",
    name: `Terminal ${profilesFor(toolWorkspaceRoot()).length + 1}`,
    shellId: draft.shellId,
    shellType: draft.shellType,
    startupCommand: "",
  });
  setNotice(tr("terminal.profiles.saved", { name: saved?.name ?? name }), "success");
}

export async function deleteProfile(profileId: string): Promise<void> {
  const workspaceId = toolWorkspaceId();
  if (!workspaceId) return;
  const scope = scopeKey();
  const route = toolFleetRoute();
  try {
    const answer = await invokeCommand<HostProfilesAnswer>("delete_terminal_profile", {
      workspaceId,
      profileId,
    }, route);
    storeAnswer(workspaceId, answer, scope);
    setNotice(tr("terminal.profiles.deleted"), "neutral");
  } catch (error) {
    setNotice(tr("terminal.profiles.failed", { error: errorText(error) }), "warning");
  }
}

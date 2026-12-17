// Background commands of a session (wave 22 P5). A command the agent left
// running keeps its output in the runtime of the device that runs the session:
// `list_background_command_activities` lists them for the session,
// `read_background_command_output` pages their output by cursor, and
// `send_background_command_input` / `control_background_command` reach the
// process. The store mirrors those answers per session (`<deviceId>/<sessionId>`)
// and decides nothing about status, so every open pane shows its own running
// background commands independently.

import { computed, signal } from "nsh";
import { backendConnection, fleetActive, invokeCommand, type InvokeCommandOptions } from "./bridge";
import { isMissingCommand } from "./settingsMutations";
import { activeSessionDevice, activeSessionId } from "./state";

export type BackgroundCommandStatus = "running" | "exited" | "interrupted" | "killed" | "pruned" | "failed";

export interface BackgroundCommand {
  execSessionId: number;
  command: string;
  workdir?: string;
  remote: boolean;
  tty: boolean;
  status: BackgroundCommandStatus | string;
  exitCode?: number | null;
  startedAt?: number;
  endedAt?: number | null;
  truncatedFromStart?: boolean;
}

export interface BackgroundCommandsTarget {
  sessionId: string;
  deviceId: string;
}

const MAX_TRACKED_SESSIONS = 128;

/** Commands per `"<deviceId>/<sessionId>"`, as the host lists them. */
const commandsByKey = signal<Record<string, BackgroundCommand[]>>({});
const unsupportedByKey = signal<Record<string, boolean>>({});
const latestListRequestByKey = new Map<string, number>();
let trackedConnection = backendConnection();

/** The session currently displayed inside the background-commands dialog. */
export const backgroundCommandsSession = signal<string>("");
export const backgroundCommandsTarget = signal<BackgroundCommandsTarget | null>(null);
export const backgroundCommandsUnsupported = computed(() => {
  const key = backgroundCommandsSession();
  return key ? unsupportedByKey()[key] === true : false;
});

/** The command whose output sheet is open. */
export const backgroundOutputOpen = signal<BackgroundCommand | null>(null);
export const backgroundOutputText = signal("");
export const backgroundOutputNotice = signal("");
export const backgroundInputDraft = signal("");

let outputCursor: number | null = null;
let outputDevice = "";
let outputSessionKey = "";
let pollTimer: ReturnType<typeof setTimeout> | null = null;

/** Output kept on screen; older text scrolls off as the host's own buffer does. */
const OUTPUT_LIMIT = 200_000;
const POLL_MS = 1000;

function ensureCurrentConnection(): void {
  const current = backendConnection();
  if (current === trackedConnection) return;
  trackedConnection = current;
  latestListRequestByKey.clear();
  commandsByKey.set({});
  unsupportedByKey.set({});
  backgroundCommandsSession.set("");
  backgroundCommandsTarget.set(null);
  closeBackgroundOutput();
}

function keyOf(target: BackgroundCommandsTarget): string {
  return `${target.deviceId}/${target.sessionId}`;
}

function setBounded<V>(current: Record<string, V>, key: string, value: V): Record<string, V> {
  if (current[key] === value) return current;
  const keys = Object.keys(current);
  if (keys.length >= MAX_TRACKED_SESSIONS && !(key in current)) {
    const trimmed = Object.fromEntries(keys.slice(keys.length - MAX_TRACKED_SESSIONS + 1).map(k => [k, current[k]!]));
    return { ...trimmed, [key]: value };
  }
  return { ...current, [key]: value };
}

function route(deviceId: string): InvokeCommandOptions | undefined {
  return fleetActive() && deviceId ? { target: deviceId } : undefined;
}

function readCommand(raw: unknown): BackgroundCommand | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.execSessionId !== "number") return null;
  return {
    execSessionId: value.execSessionId,
    command: typeof value.command === "string" ? value.command : "",
    ...(typeof value.workdir === "string" ? { workdir: value.workdir } : {}),
    remote: value.remote === true,
    tty: value.tty === true,
    status: typeof value.status === "string" ? value.status : "unknown",
    ...(typeof value.exitCode === "number" ? { exitCode: value.exitCode } : {}),
    ...(typeof value.startedAt === "number" ? { startedAt: value.startedAt } : {}),
    ...(typeof value.endedAt === "number" ? { endedAt: value.endedAt } : {}),
    ...(value.truncatedFromStart === true ? { truncatedFromStart: true } : {}),
  };
}

/** The commands still running for one session, in the host's order. */
export function runningBackgroundCommandsFor(target: BackgroundCommandsTarget | null): BackgroundCommand[] {
  ensureCurrentConnection();
  if (!target?.sessionId) return [];
  const rows = commandsByKey()[keyOf(target)] ?? [];
  return rows.filter(command => command.status === "running");
}

/** Running commands for the currently inspected session (or active session as fallback). */
export const runningBackgroundCommands = computed(() => {
  const inspected = backgroundCommandsTarget();
  if (inspected) return runningBackgroundCommandsFor(inspected);
  const id = activeSessionId();
  return id ? runningBackgroundCommandsFor({ sessionId: id, deviceId: activeSessionDevice() }) : [];
});

/** Lists one session's background commands on its owning device. */
export async function loadBackgroundCommands(target: BackgroundCommandsTarget): Promise<void> {
  ensureCurrentConnection();
  const key = keyOf(target);
  const connection = backendConnection();
  const request = (latestListRequestByKey.get(key) ?? 0) + 1;
  latestListRequestByKey.set(key, request);
  try {
    const answer = await invokeCommand<{ activities?: unknown[] }>(
      "list_background_command_activities",
      { agentSessionId: target.sessionId },
      route(target.deviceId),
    );
    if (connection !== backendConnection() || latestListRequestByKey.get(key) !== request) return;
    const rows = (Array.isArray(answer?.activities) ? answer.activities : [])
      .map(readCommand)
      .filter((row): row is BackgroundCommand => row !== null);
    unsupportedByKey.update(current => setBounded(current, key, false));
    commandsByKey.update(current => setBounded(current, key, rows));
  } catch (error) {
    if (connection !== backendConnection() || latestListRequestByKey.get(key) !== request) return;
    commandsByKey.update(current => setBounded(current, key, []));
    unsupportedByKey.update(current =>
      setBounded(current, key, isMissingCommand(error, "list_background_command_activities")),
    );
  }
}

export function selectBackgroundCommandsDialogTarget(target: BackgroundCommandsTarget | null): void {
  ensureCurrentConnection();
  backgroundCommandsTarget.set(target);
  backgroundCommandsSession.set(target ? keyOf(target) : "");
}

function appendOutput(text: string, reset: boolean): void {
  const next = (reset ? "" : backgroundOutputText()) + text;
  backgroundOutputText.set(next.length > OUTPUT_LIMIT ? next.slice(next.length - OUTPUT_LIMIT) : next);
}

async function readOutput(): Promise<void> {
  const command = backgroundOutputOpen();
  if (!command) return;
  const sessionKey = outputSessionKey;
  const connection = backendConnection();
  const matchesCommand = (row: BackgroundCommand | null) =>
    row?.execSessionId === command.execSessionId && row.remote === command.remote;
  try {
    const answer = await invokeCommand<{
      metadata?: unknown;
      cursor?: number;
      reset?: boolean;
      snapshot?: string | null;
      chunks?: string[];
    }>(
      "read_background_command_output",
      {
        execSessionId: command.execSessionId,
        remote: command.remote,
        cursor: outputCursor,
      },
      route(outputDevice),
    );
    if (connection !== backendConnection() || outputSessionKey !== sessionKey || !matchesCommand(backgroundOutputOpen())) return;
    const reset = answer?.reset === true || outputCursor === null;
    const text = `${answer?.snapshot ?? ""}${(answer?.chunks ?? []).join("")}`;
    if (reset || text) appendOutput(text, reset);
    if (typeof answer?.cursor === "number") outputCursor = answer.cursor;
    const metadata = readCommand(answer?.metadata);
    if (metadata) {
      backgroundOutputOpen.set(metadata);
      if (metadata.status !== "running" && sessionKey) {
        commandsByKey.update(current => {
          const rows = current[sessionKey];
          if (!rows) return current;
          return setBounded(current, sessionKey, rows.map(row => matchesCommand(row) ? metadata : row));
        });
      }
    }
    backgroundOutputNotice.set("");
  } catch (error) {
    backgroundOutputNotice.set(error instanceof Error ? error.message : String(error ?? ""));
  }
}

function schedulePoll(): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    const command = backgroundOutputOpen();
    if (!command) return;
    void readOutput().then(() => {
      // Output stops growing once the process ended; one last read settles it.
      if (backgroundOutputOpen()?.status === "running") schedulePoll();
    });
  }, POLL_MS);
}

/** Opens the output of one command and follows it while it runs. */
export async function openBackgroundOutput(
  command: BackgroundCommand,
  deviceId: string,
  sessionId?: string,
): Promise<void> {
  ensureCurrentConnection();
  backgroundOutputOpen.set(command);
  backgroundOutputText.set("");
  backgroundOutputNotice.set("");
  backgroundInputDraft.set("");
  outputCursor = null;
  outputDevice = deviceId;
  outputSessionKey = sessionId ? `${deviceId}/${sessionId}` : backgroundCommandsSession();
  await readOutput();
  if (backgroundOutputOpen()?.status === "running") schedulePoll();
}

export function closeBackgroundOutput(): void {
  backgroundOutputOpen.set(null);
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

/** Types a line into the process (Return appended). */
export async function sendBackgroundInput(text: string, appendEnter = true): Promise<void> {
  const command = backgroundOutputOpen();
  if (!command || (!text && !appendEnter)) return;
  await invokeCommand<unknown>(
    "send_background_command_input",
    { execSessionId: command.execSessionId, remote: command.remote, chars: text, appendEnter },
    route(outputDevice),
  );
  backgroundInputDraft.set("");
  await readOutput();
}

/** Interrupts (Ctrl+C) or kills the process. */
export async function controlBackgroundCommand(action: "interrupt" | "kill"): Promise<void> {
  const command = backgroundOutputOpen();
  if (!command) return;
  await invokeCommand<unknown>(
    "control_background_command",
    { execSessionId: command.execSessionId, action, remote: command.remote },
    route(outputDevice),
  );
  await readOutput();
}

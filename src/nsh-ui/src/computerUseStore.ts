// Desktop control permissions (wave 22 P5). The device in the settings scope
// answers `computer_use_get_status` with its own permission rows (kind, state,
// whether it can still ask, the system pane); a device without desktop
// automation (a CLI host, a phone) refuses the command and the page says so.
// Requests and the system settings pane run on that device.

import { signal } from "nsh";
import { backendConnection, invokeCommand } from "./bridge";
import { isCommandUnavailable } from "./hostCommands";
import { deviceContext } from "./state";
import { errorMessageOf } from "./shared/errorUtils";

export type ComputerPermissionState = "granted" | "required" | "session_required" | "not_required" | "unavailable";

export interface ComputerPermissionRow {
  kind: string;
  state: ComputerPermissionState | string;
  requestable: boolean;
  settingsUrl?: string | null;
  detail?: string;
}

export interface ComputerUseStatus {
  enabled: boolean;
  platform: string;
  permissions: ComputerPermissionRow[];
}

export const computerUseStatus = signal<ComputerUseStatus | null>(null);
export const computerUseState = signal<"loading" | "ready" | "unsupported" | "failed">("loading");
export const computerUseNotice = signal("");
export const computerUseBusy = signal<string | null>(null);

function readStatus(raw: unknown): ComputerUseStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const permissions = (value.permissions ?? {}) as Record<string, unknown>;
  if (!Array.isArray(permissions.permissions) || !permissions.permissions.length) return null;
  const rows = permissions.permissions;
  return {
    enabled: value.computerUseEnabled === true,
    platform: typeof permissions.platform === "string" ? permissions.platform : "",
    permissions: rows
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
      .map(row => ({
        kind: String(row.kind ?? ""),
        state: String(row.state ?? "unavailable"),
        requestable: row.requestable === true,
        settingsUrl: typeof row.settings_url === "string" ? row.settings_url : null,
        ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
      }))
      .filter(row => row.kind !== ""),
  };
}

let scope = 0;
let read = 0;

export function resetComputerUse(): void {
  scope++;
  computerUseStatus.set(null);
  computerUseBusy.set(null);
  computerUseNotice.set("");
  computerUseState.set("loading");
}

function permissionContext() {
  const generation = scope;
  const target = deviceContext();
  const connection = backendConnection();
  return { target, current: () => generation === scope && target === deviceContext() && connection === backendConnection() };
}

export async function loadComputerUseStatus(): Promise<void> {
  const { target, current } = permissionContext();
  const ticket = ++read;
  computerUseState.set("loading");
  computerUseNotice.set("");
  try {
    const status = readStatus(await invokeCommand<unknown>("computer_use_get_status", undefined, { target }));
    if (!current() || ticket !== read) return;
    computerUseStatus.set(status);
    computerUseState.set(status ? "ready" : "unsupported");
  } catch (error) {
    if (!current() || ticket !== read) return;
    const unsupported = isCommandUnavailable(error, "computer_use_get_status");
    computerUseStatus.set(null);
    computerUseState.set(unsupported ? "unsupported" : "failed");
    if (!unsupported) computerUseNotice.set(errorMessageOf(error));
  }
}

/** A late permission reply must not change the next device's controls. */
async function permissionAction(kind: string, action: "request" | "open"): Promise<void> {
  if (computerUseBusy()) return;
  const { target, current } = permissionContext();
  computerUseBusy.set(kind);
  computerUseNotice.set("");
  try {
    if (action === "request") {
      await invokeCommand("computer_use_request_permission", { kind }, { target });
      if (current()) await loadComputerUseStatus();
    } else {
      await invokeCommand("computer_use_open_system_settings", { pane: systemSettingsPane(kind) }, { target });
    }
  } catch (error) {
    if (current()) computerUseNotice.set(errorMessageOf(error));
  } finally {
    if (current()) computerUseBusy.set(null);
  }
}

export function requestComputerPermission(kind: string): Promise<void> {
  return permissionAction(kind, "request");
}

/** The system settings pane the backend opens for a permission kind. */
export function systemSettingsPane(kind: string): string {
  return kind === "screen_recording" ? "screen_capture" : kind;
}

export function openComputerUseSettings(kind: string): Promise<void> {
  return permissionAction(kind, "open");
}

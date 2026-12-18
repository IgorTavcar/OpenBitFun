// AuxPane / tool-workbench scope resolution.
//
// Full-width tool scenes (`files`, `git`, `terminal`, `browser`, `spaces`)
// operate on the global `activeWorkspace()` / `deviceContext()`. When the
// right inspector (`AuxPane`) is open beside dual split sessions, it explicitly
// binds to either Pane 0 or Pane 1 (`auxOwnerPane`), keeping its open files,
// diffs, and terminals stable across casual pane clicks while letting the user
// switch ownership directly from the AuxPane header.

import { computed, effect } from "nsh";
import type { WorkspaceRecord } from "./api";
import { fleetActive, type InvokeCommandOptions } from "./bridge";
import { fleetDeviceById, fleetSessionRow } from "./fleetStore";
import type { WorkspaceKey } from "./fleetTypes";
import { isRemoteWorkspace } from "./shared/workspaceUtils";
import { remoteWorkspaceAliasOf } from "./sshRemoteStore";
import {
  activeScene,
  activeSession,
  activeSessionDevice,
  activeSessionId,
  activeWorkspace,
  activeWorkspaceId,
  activeWorkspaceKey,
  activeWorkspaceRoot,
  auxOwnerPane,
  auxPaneOpen,
  auxPaneTab,
  deviceContext,
  focusedPane,
  onWorkspaceChanged,
  secondarySessionDevice,
  secondarySessionId,
  secondaryWorkspaceId,
  splitPaneOpen,
} from "./state";
import {
  secondarySessionTitle,
  secondaryWorkspaceName,
  secondaryWorkspaceRecord,
  secondaryWorkspaceRoot,
} from "./splitSessionStore";

/** True when AuxPane is actively inspecting Pane 1 (the secondary split session). */
export const auxUsingSecondary = computed<boolean>(() =>
  activeScene() === "sessions" &&
  auxPaneOpen() &&
  splitPaneOpen() &&
  auxOwnerPane() === 1 &&
  Boolean(secondarySessionId()),
);

/** Effective device id for tool workbenches (Files, Git, Terminal, Browser, Spaces). */
export const toolDeviceId = computed<string>(() =>
  auxUsingSecondary() ? secondarySessionDevice() : deviceContext(),
);

/** Stable per-device cache key for tool stores. */
export const toolDeviceScopeKey = computed<string>(() => toolDeviceId() || "local");

/** Explicit fleet route targeting the current tool scope's device. */
export function toolFleetRoute(deviceId: string = toolDeviceId()): InvokeCommandOptions | undefined {
  return fleetActive() && deviceId ? { target: deviceId } : undefined;
}

/** Effective workspace id for tool workbenches. */
export const toolWorkspaceId = computed<string | null>(() =>
  auxUsingSecondary() ? secondaryWorkspaceId() : activeWorkspaceId(),
);

/** Effective workspace record for tool workbenches. */
export const toolWorkspace = computed<WorkspaceRecord | null>(() =>
  auxUsingSecondary() ? secondaryWorkspaceRecord() : activeWorkspace(),
);

/** Effective workspace root path for tool workbenches. */
export const toolWorkspaceRoot = computed<string>(() =>
  auxUsingSecondary() ? secondaryWorkspaceRoot() : activeWorkspaceRoot(),
);

/** Effective workspace key (`{ deviceId, workspaceId }`) for tool workbenches. */
export const toolWorkspaceKey = computed<WorkspaceKey | null>(() => {
  if (!auxUsingSecondary()) return activeWorkspaceKey();
  const workspaceId = secondaryWorkspaceId();
  return workspaceId ? { deviceId: secondarySessionDevice(), workspaceId } : null;
});

/** Whether the effective tool workspace is a remote SSH/container workspace. */
export const toolIsRemote = computed<boolean>(() => isRemoteWorkspace(toolWorkspace()));

/** Effective session id for session-scoped tools (Browser, Whiteboard). */
export const toolSessionId = computed<string | null>(() =>
  auxUsingSecondary() ? secondarySessionId() : activeSessionId(),
);

/** Effective session device id for session-scoped tools. */
export const toolSessionDevice = computed<string>(() =>
  auxUsingSecondary() ? secondarySessionDevice() : activeSessionDevice(),
);

/** Reactive signature changing only when the effective `(device, workspace)` for tools changes. */
export const toolScopeSignature = computed<string>(
  () => `${toolDeviceScopeKey()}::${toolWorkspaceId() ?? ""}::${toolWorkspaceRoot()}`,
);

const toolWorkspaceListeners = new Set<() => void>();
let toolScopeWatcherInstalled = false;

function ensureToolScopeWatcher(): void {
  if (toolScopeWatcherInstalled) return;
  toolScopeWatcherInstalled = true;
  let lastSig = toolScopeSignature();
  const notifyIfChanged = () => {
    const next = toolScopeSignature();
    if (next === lastSig) return;
    lastSig = next;
    for (const listener of [...toolWorkspaceListeners]) {
      try {
        listener();
      } catch {
        // One tool store's failure must not block the others.
      }
    }
  };
  onWorkspaceChanged(notifyIfChanged);
  effect(() => {
    toolScopeSignature();
    notifyIfChanged();
  });
}

/**
 * Subscribe to effective tool-workspace switches (both global workspace changes
 * and explicit AuxPane owner flips between Pane 0 and Pane 1 when their
 * workspaces/devices differ).
 */
export function onToolWorkspaceChanged(listener: () => void): () => void {
  ensureToolScopeWatcher();
  toolWorkspaceListeners.add(listener);
  return () => {
    toolWorkspaceListeners.delete(listener);
  };
}

export interface AuxPaneScopeInfo {
  pane: 0 | 1;
  workspaceName: string;
  deviceId: string;
  deviceName: string;
  deviceKind?: string;
  isRemoteDevice: boolean;
  sessionTitle: string;
}

/** Compact display metadata for Pane 0 or Pane 1 in the AuxPane scope switcher and tooltips. */
export function auxPaneScopeInfo(pane: 0 | 1): AuxPaneScopeInfo {
  const isSecondary = pane === 1;
  const deviceId = isSecondary ? secondarySessionDevice() : activeSessionDevice() || deviceContext();
  const device = fleetDeviceById(deviceId);
  const wsRecord = isSecondary ? secondaryWorkspaceRecord() : activeWorkspace();
  const baseName = isSecondary ? secondaryWorkspaceName() : (wsRecord?.name ?? "");
  const alias = remoteWorkspaceAliasOf(wsRecord);
  const workspaceName = baseName ? (alias ? `${baseName} · ${alias}` : baseName) : "";
  let sessionTitle = "";
  if (isSecondary) {
    sessionTitle = secondarySessionTitle();
  } else {
    const session = activeSession();
    const id = activeSessionId();
    const row = id ? fleetSessionRow(activeSessionDevice(), id) : null;
    sessionTitle = session?.sessionName?.trim() || row?.title || workspaceName;
  }
  return {
    pane,
    workspaceName,
    deviceId,
    deviceName: device?.name ?? "",
    deviceKind: device?.hostKind,
    isRemoteDevice: Boolean(device && !device.isClientDevice),
    sessionTitle,
  };
}

/** Whether Pane 0 and Pane 1 currently belong to different workspaces or devices. */
export const splitPanesHaveDifferentWorkspaces = computed<boolean>(() => {
  if (!splitPaneOpen() || !secondarySessionId()) return false;
  const primaryDev = activeSessionDevice() || deviceContext();
  const secondaryDev = secondarySessionDevice();
  if (fleetActive() && primaryDev !== secondaryDev) return true;
  const primaryWs = activeWorkspaceId() ?? "";
  const secondaryWs = secondaryWorkspaceId() ?? "";
  return Boolean(primaryWs && secondaryWs && primaryWs !== secondaryWs);
});

/**
 * Whether AuxPane should show its pane/workspace scope switcher chip:
 * - Always when dual split panes live in different workspaces or devices;
 * - Also on session-scoped tabs (`whiteboard`, `browser`) when two sessions are open.
 */
export const auxShowScopeSwitcher = computed<boolean>(() => {
  if (activeScene() !== "sessions" || !splitPaneOpen() || !secondarySessionId()) return false;
  if (splitPanesHaveDifferentWorkspaces()) return true;
  const tab = auxPaneTab();
  return tab === "whiteboard" || tab === "browser";
});

/** Target pane info used by the "Open side pane" tooltip while AuxPane is closed. */
export function pendingAuxOpenTargetInfo(): AuxPaneScopeInfo | null {
  if (!splitPaneOpen() || !secondarySessionId()) return null;
  const target: 0 | 1 = focusedPane() === 1 ? 1 : 0;
  return auxPaneScopeInfo(target);
}

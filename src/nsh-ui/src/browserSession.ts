// What ties the browser to the session around it (wave 22): an agent page
// the open session opened presents in that session's inspector, a picked
// page element lands in the composer, and a workspace's HTML file previews
// through the workspace's device.
//
// `browserStore.ts` is also loaded by the native shell's actuator before the
// app state exists, so it takes these as hooks; this module installs them
// when the Browser tool's module loads (App.tsx imports it at startup).

import { readFileContent } from "./api";
import { entryDeviceId, windowShellId } from "./bridge";
import { fleetWorkspaceByKey } from "./fleetStore";
import { isRemoteWorkspace } from "./shared/workspaceUtils";
import {
  HTML_PREVIEW_MAX_BYTES,
  htmlPreview,
  htmlPreviewNotice,
  installBrowserSessionHooks,
} from "./browserStore";
import { localizeHostError, tr } from "./i18n";
import {
  activeScene,
  activeSessionDevice,
  activeSessionId,
  composerText,
  navigateScene,
  openInAuxPane,
  secondarySessionDevice,
  secondarySessionId,
  splitPaneOpen,
  workspaces,
} from "./state";
import { secondaryComposerText } from "./splitSessionStore";
import { auxUsingSecondary, toolDeviceId, toolFleetRoute, toolWorkspaceId } from "./auxScope";
import { compactLayout } from "./theme";

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  return typeof error === "string" ? error : JSON.stringify(error);
}

/** Which pane owns an agent page opened by `sessionId`, or `null` when not shown here. */
function agentPageOwnerPane(sessionId: string | null): 0 | 1 | null {
  if (!sessionId || compactLayout() || activeScene() !== "sessions") return null;
  if (activeSessionId() === sessionId) {
    const device = activeSessionDevice();
    return !device || device === entryDeviceId() ? 0 : null;
  }
  if (splitPaneOpen() && secondarySessionId() === sessionId) {
    const device = secondarySessionDevice();
    return !device || device === entryDeviceId() ? 1 : null;
  }
  return null;
}

/** Whether a page the agent of `sessionId` opened belongs in the inspector now. */
export function sessionShowsAgentPage(sessionId: string | null): boolean {
  return agentPageOwnerPane(sessionId) !== null;
}

function insertIntoComposer(text: string): void {
  const target = auxUsingSecondary() ? secondaryComposerText : composerText;
  target.update(current => `${current}${current && !/\s$/.test(current) ? " " : ""}${text} `);
}

/** Whether a workspace file lives on this desktop (not a remote host or another device). */
function fileIsOnThisDesktop(deviceId: string | null): boolean {
  if (windowShellId() !== "nsh-desktop") return false;
  return !deviceId || deviceId === entryDeviceId();
}

/**
 * Opens a workspace's HTML file in the browser (the inspector beside a
 * session, else the Browser tool). Reads it through the workspace's device.
 */
export async function openHtmlPreview(options: {
  path: string;
  workspaceId?: string | null;
  deviceId?: string | null;
  inInspector?: boolean;
}): Promise<void> {
  const workspaceId = options.workspaceId ?? toolWorkspaceId() ?? null;
  const deviceId = options.deviceId ?? (toolDeviceId() || null);
  const name = options.path.replace(/\\/g, "/").split("/").pop() || options.path;
  htmlPreviewNotice.set(null);
  if (options.inInspector && !compactLayout()) openInAuxPane("browser");
  else navigateScene("browser");
  let html: string;
  try {
    html = (await readFileContent(workspaceId ?? "", options.path, undefined, toolFleetRoute(deviceId ?? undefined))) ?? "";
  } catch (error) {
    htmlPreview.set(null);
    htmlPreviewNotice.set(tr("browser.preview.readFailed", { error: localizeHostError(errorText(error)) }));
    return;
  }
  if (html.length > HTML_PREVIEW_MAX_BYTES) {
    htmlPreview.set(null);
    htmlPreviewNotice.set(tr("browser.preview.tooLarge", { name }));
    return;
  }
  htmlPreview.set({
    path: options.path,
    name,
    html,
    onThisDesktop: fileIsOnThisDesktop(deviceId) && !workspaceIsRemote(workspaceId, deviceId),
    workspaceId,
    deviceId,
  });
}

/** A remote workspace (SSH, Docker, WSL) keeps its files on another host. */
function workspaceIsRemote(workspaceId: string | null, deviceId: string | null): boolean {
  if (!workspaceId) return false;
  if (deviceId) {
    const fleetWorkspace = fleetWorkspaceByKey({ deviceId, workspaceId });
    if (fleetWorkspace) {
      const kind = String(fleetWorkspace.kind ?? "").toLowerCase();
      return kind === "remote_ssh" || kind === "remote";
    }
  }
  const workspace = workspaces().find(item => item.id === workspaceId);
  return isRemoteWorkspace(workspace);
}


installBrowserSessionHooks({
  agentPageOpened: sessionId => {
    const pane = agentPageOwnerPane(sessionId);
    if (pane !== null) openInAuxPane("browser", undefined, pane);
  },
  insertIntoComposer,
  previewLocalHtml: path => openHtmlPreview({ path, inInspector: activeScene() !== "browser" }),
});

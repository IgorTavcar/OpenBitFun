// Backend-driven routing for clicking file links in Sessions and launching
// local files in the operating system's default application.
//
// All format classification, size thresholds, preference rules, safety caps,
// and locality policy live in Rust (`openbitfun_product_domains::file_open_policy`),
// served by `resolve_file_open_action`. This module only reports client runtime
// capabilities (`clientLocality`, `clientSupportsPdfPreview`), forwards the
// user's stored `app.flow_chat.file_link_open_behavior` preference, and runs
// the returned UI or external-open action without duplicating policy rules.

import { getConfig, revealInExplorer } from "./api";
import { invokeCommand } from "./bridge";
import { pdfPreviewSupported } from "./fileStore";
import { fleetDeviceById } from "./fleetStore";
import { basename, formatBytes } from "./format";
import { isCommandUnavailable } from "./hostCommands";
import { localizeHostError, tr } from "./i18n";
import { isDesktopLocalShell, isDeviceOnThisMachine } from "./shared/deviceScope";
import { errorMessageOf } from "./shared/errorUtils";
import { activeWorkspaceKey, openInAuxPane, secondarySessionDevice, secondaryWorkspaceId } from "./state";
import { pushToast } from "./ui/overlays";

export const FILE_LINK_OPEN_BEHAVIOR_CONFIG_PATH = "app.flow_chat.file_link_open_behavior";

export type FileOpenBehaviorPreference = "auto" | "inline_preview" | "external_app";

export type FileOpenClientLocality = "local_desktop" | "remote_device" | "no_local_shell";

export type FileOpenAction = "inline_preview" | "open_external" | "unsupported";

export type FileOpenCategory =
  | "markdown"
  | "text_or_code"
  | "image"
  | "office_document"
  | "pdf"
  | "archive"
  | "media"
  | "binary"
  | "directory"
  | "unknown";

export type FileOpenReason =
  | "inline_supported"
  | "format_prefers_external"
  | "exceeds_inline_size_limit"
  | "exceeds_inline_safety_limit"
  | "format_not_previewable_inline"
  | "inline_preview_unavailable"
  | "user_prefers_external"
  | "directory_opens_externally"
  | "remote_workspace_external_unavailable"
  | "remote_device_external_unavailable"
  | "client_no_local_shell"
  | "host_no_desktop_shell";

export interface FileOpenDecision {
  action: FileOpenAction;
  category: FileOpenCategory;
  reason: FileOpenReason;
  sizeBytes?: number;
  inlineLimitBytes?: number;
  isRemoteWorkspace?: boolean;
  canDownload?: boolean;
}

export interface OpenFileInExternalAppResponse {
  outcome: "opened_external" | "revealed_in_file_manager";
  method?: string;
  fallbackReason?: string;
}

export interface OpenFileExternallyOptions {
  path: string;
  workspaceId?: string | null;
  deviceId?: string | null;
  isRemoteWorkspace?: boolean;
  /** Only automatic handoffs need an explanation. */
  reason?: FileOpenReason;
}

export interface OpenSessionFileLinkOptions extends OpenFileExternallyOptions {
  pane?: 0 | 1;
  line?: number;
}

export function clientLocalityForDevice(deviceId?: string | null): FileOpenClientLocality {
  if (!isDesktopLocalShell()) return "no_local_shell";
  return isDeviceOnThisMachine(deviceId || undefined) ? "local_desktop" : "remote_device";
}

function deviceLabelOf(deviceId?: string | null): string {
  const name = fleetDeviceById(deviceId)?.name?.trim();
  return name || tr("files.openExternalUnknownDevice");
}

function displayNameOf(path: string): string {
  return basename(path) || path;
}

function parsePreference(value: unknown): FileOpenBehaviorPreference | undefined {
  if (value === "auto" || value === "inline_preview" || value === "external_app") {
    return value;
  }
  return undefined;
}

async function readStoredFileLinkPreference(
  route?: { target: string },
): Promise<FileOpenBehaviorPreference | undefined> {
  try {
    const value = await getConfig(FILE_LINK_OPEN_BEHAVIOR_CONFIG_PATH, true, route);
    return parsePreference(value);
  } catch {
    return undefined;
  }
}

function pushUnsupportedToast(
  path: string,
  reason: FileOpenReason,
  deviceId?: string | null,
): void {
  const name = displayNameOf(path);
  switch (reason) {
    case "remote_workspace_external_unavailable":
      pushToast(tr("files.openExternalRemoteWorkspace", { name }), "warning");
      return;
    case "remote_device_external_unavailable":
      pushToast(
        tr("files.openExternalRemoteDevice", { name, device: deviceLabelOf(deviceId) }),
        "warning",
      );
      return;
    case "host_no_desktop_shell":
      pushToast(
        tr("files.openExternalCliPeer", { name, device: deviceLabelOf(deviceId) }),
        "warning",
      );
      return;
    default:
      pushToast(tr("files.openExternalNoLocalShell", { name }), "warning");
  }
}

type FileLocation = Pick<OpenFileExternallyOptions, "isRemoteWorkspace" | "deviceId">;

function localActionUnavailable(location: FileLocation): FileOpenReason | undefined {
  if (location.isRemoteWorkspace) return "remote_workspace_external_unavailable";
  const locality = clientLocalityForDevice(location.deviceId);
  if (locality === "no_local_shell") return "client_no_local_shell";
  if (locality === "remote_device") return "remote_device_external_unavailable";
  return undefined;
}

export function canUseLocalFileActions(location: FileLocation): boolean {
  return !localActionUnavailable(location);
}

function checkLocalFileAction(options: OpenFileExternallyOptions): boolean {
  const reason = localActionUnavailable(options);
  if (!reason) return true;
  pushUnsupportedToast(options.path, reason, options.deviceId);
  return false;
}

/** Reveal selects a file without executing it. Unlike default-app launch, this
 * command is routed by workspace, so keep the originating device explicit. */
export async function revealFileInManager(options: OpenFileExternallyOptions): Promise<boolean> {
  if (!checkLocalFileAction(options)) return false;
  try {
    await revealInExplorer(options.path, options.workspaceId ?? undefined,
      options.deviceId ? { target: options.deviceId } : undefined);
    return true;
  } catch (error) {
    pushToast(tr("files.revealFailed", {
      name: displayNameOf(options.path),
      error: localizeHostError(errorMessageOf(error)),
    }), "error");
    return false;
  }
}

/** Explicitly opening a local file with the system default application. */
export async function openFileExternally(options: OpenFileExternallyOptions): Promise<boolean> {
  if (!checkLocalFileAction(options)) return false;
  const name = displayNameOf(options.path);
  const payload = {
    path: options.path,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
  };

  try {
    const reply = await invokeCommand<OpenFileInExternalAppResponse | null>(
      "open_file_in_external_app",
      payload,
    );
    if (reply?.outcome === "revealed_in_file_manager") {
      pushToast(tr("files.openExternalRevealedFallback", { name }), "warning");
      return true;
    }
    if (reply?.outcome !== "opened_external") {
      pushToast(tr("files.openExternalUnconfirmed", { name }), "warning");
      return false;
    }
    if (options.reason === "inline_preview_unavailable") {
      pushToast(tr("files.openExternalPreviewUnavailableFallback", { name }), "info");
    } else {
      pushToast(tr("files.openedInExternalApp", { name }), "info");
    }
    return true;
  } catch (error) {
    if (isCommandUnavailable(error, "open_file_in_external_app")) {
      // Older 2.0 desktop backend without `open_file_in_external_app`: try
      // revealing in the OS file manager and surface an explicit notice.
      if (!await revealFileInManager(options)) return false;
      pushToast(tr("files.openExternalRevealedFallback", { name }), "warning");
      return true;
    }
    pushToast(
      tr("files.openExternalFailed", {
        name,
        error: localizeHostError(errorMessageOf(error)),
      }),
      "error",
    );
    return false;
  }
}

function previewSessionFile(options: OpenSessionFileLinkOptions): void {
  // A delayed decision must not send a path to a different workspace after a
  // split closes or the reader switches sessions.
  const owner = options.pane === 1
    ? { workspaceId: secondaryWorkspaceId(), deviceId: secondarySessionDevice() }
    : activeWorkspaceKey();
  if ((options.workspaceId && owner?.workspaceId !== options.workspaceId) ||
      (options.deviceId && owner?.deviceId !== options.deviceId)) return;
  openInAuxPane("files", options.path, options.pane, options.line);
}

/**
 * Handles a clicked file link/path from Sessions (message replies, tool cards,
 * plan cards) by reporting client capabilities & preference to the
 * workspace-owning backend and executing its authoritative open decision
 * (`inline_preview` vs. `open_external` vs. `unsupported`).
 */
export async function openSessionFileLink(options: OpenSessionFileLinkOptions): Promise<void> {
  const locality = clientLocalityForDevice(options.deviceId);
  const route = options.deviceId ? { target: options.deviceId } : undefined;
  const preference = await readStoredFileLinkPreference(route);
  const payload = {
    path: options.path,
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    clientLocality: locality,
    clientSupportsPdfPreview: pdfPreviewSupported(),
    ...(preference ? { preference } : {}),
  };

  let decision: FileOpenDecision;
  try {
    const reply = await invokeCommand<FileOpenDecision | null>(
      "resolve_file_open_action",
      payload,
      route,
    );
    if (!reply || !reply.action) {
      throw new Error("Empty file-open decision from host");
    }
    decision = reply;
  } catch (error) {
    if (isCommandUnavailable(error, "resolve_file_open_action")) {
      // Older 2.0 backend without `resolve_file_open_action`: fall back to the
      // existing Files pane path (which still checks file size before reading).
      previewSessionFile(options);
      return;
    }
    pushToast(
      tr("files.openLinkFailed", {
        name: displayNameOf(options.path),
        error: localizeHostError(errorMessageOf(error)),
      }),
      "error",
    );
    return;
  }

  if (decision.action === "inline_preview") {
    previewSessionFile(options);
    return;
  }

  if (decision.action === "open_external") {
    const target = {
      ...options,
      isRemoteWorkspace: options.isRemoteWorkspace || decision.isRemoteWorkspace,
      reason: decision.reason,
    };
    // The owner decides what the preview can handle. Only the delivery of
    // these reasons differs from a normal request to launch a default app.
    switch (decision.reason) {
      case "exceeds_inline_size_limit":
      case "exceeds_inline_safety_limit":
      case "format_not_previewable_inline": {
        if (!await revealFileInManager(target)) return;
        const name = displayNameOf(options.path);
        pushToast(decision.reason !== "format_not_previewable_inline" && decision.sizeBytes != null
          ? tr("files.revealedLargeFile", { name, size: formatBytes(decision.sizeBytes) })
          : tr("files.revealedNoPreview", { name }), "info");
        return;
      }
      default:
        await openFileExternally(target);
    }
    return;
  }

  pushUnsupportedToast(options.path, decision.reason, options.deviceId);
}

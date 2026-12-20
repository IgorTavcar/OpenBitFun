// Workspace actions (ux-redesign §3.6: a workspace row in All sessions › By
// device): the ⋯ menu that replaced the old sidebar's workspace menu, and the
// rename and assistant reset/delete dialogs it opens.
//
// Display only: each action is one backend command for the workspace's own
// device. A workspace of the device whose workspace list is loaded here (a
// backend without the fleet layer, or the current device context) keeps the
// `state.ts` / `sshRemoteStore.ts` actions so the open lists update in place;
// a workspace of another device is reached with an explicit `fleet_call`
// target and the navigator is read again. SSH actions keep the workspace's
// device even when a session on another device is in the foreground.

import { Clipboard, signal, Text, View, type JSX } from "nsh";
import { revealInExplorer, type WorkspaceRecord } from "../api";
import { saveAssistantWorkspaceAvatar } from "../assistantStore";
import { fleetActive, invokeCommand, invokeRawCommand, listenEvent } from "../bridge";
import { fleetDeviceById, refreshFleetNavigator } from "../fleetStore";
import { formatBytes } from "../format";
import { isCommandUnavailable } from "../hostCommands";
import { isTransferCancelled } from "../shared/errorUtils";
import { isAssistantWorkspace } from "../shared/workspaceUtils";
import { localizeHostError, tr } from "../i18n";
import {
  closeWorkspaceRecord,
  connectionStatusOf,
  disconnectSsh,
  openPortForwardModal,
  openSshConnectionModal,
  pickDirectoryForDevice,
  remoteWorkspaceAliasOf,
} from "../sshRemoteStore";
import {
  closeWorkspace,
  deviceContext,
  loadWorkspaces,
  navigateScene,
  openInAuxPane,
  renameWorkspace,
  selectWorkspace,
  workspaces,
} from "../state";
import { openTerminal } from "../terminalStore";
import {
  compactLayout,
  fontMono,
  layout,
  palette,
  radii,
  space,
  textStyle,
  touchSlop,
} from "../theme";
import { Icon, type IconName } from "./icons";
import { pressTransition, tactileActiveStyle } from "./motion";
import { sessionIsOnThisMachine } from "./sessionActions";
import { ASSISTANT_AVATAR_PRESETS, AssistantAvatar, assistantAvatarPreset, DEFAULT_ASSISTANT_AVATAR } from "./studio";
import { openWorkspaceSessionBatch, WorkspaceSessionBatchDialog } from "./workspaceSessionBatch";
import { FloatingNotice, ModalDialog, pushToast, type DropdownMenuItem } from "./overlays";
import { Button, focusRingStyle, IconButton, SkeletonBlock, TextField } from "./primitives";

/** A workspace anywhere on the account. `deviceId` is `""` on a backend without the fleet layer. */
export interface WorkspaceActionTarget {
  workspaceId: string;
  deviceId: string;
  name: string;
  /** POSIX for remote roots; never split with host path rules. */
  rootPath: string;
  kind?: string;
  sshHost?: string;
  connectionId?: string;
  connectionName?: string;
  assistantAvatar?: string;
  directoryUnavailable?: boolean;
}

const renameTarget = signal<WorkspaceActionTarget | null>(null);
const renameDraft = signal("");
const renameBusy = signal(false);
const renameError = signal("");
const assistantTarget = signal<(WorkspaceActionTarget & { action: "reset" | "delete" }) | null>(null);
const assistantBusy = signal(false);

function errorText(error: unknown): string {
  return localizeHostError(error instanceof Error ? error.message : String(error ?? ""));
}

function isAssistant(target: WorkspaceActionTarget | null): boolean {
  return isAssistantWorkspace({ workspaceKind: target?.kind });
}

function isRemoteKind(kind: string | undefined, record?: WorkspaceRecord): boolean {
  const value = (kind ?? record?.workspaceKind ?? "").toLowerCase();
  if (value.includes("assistant")) return false;
  return Boolean(
    record?.connectionId?.trim() ||
      value === "remote" ||
      value.includes("ssh") ||
      value.includes("remote") ||
      value.includes("docker") ||
      value.includes("container") ||
      value.includes("wsl"),
  );
}

/** The loaded record of a workspace of the current device context (or the only backend), else `undefined`. */
function loadedRecord(target: WorkspaceActionTarget): WorkspaceRecord | undefined {
  if (fleetActive() && target.deviceId !== deviceContext()) return undefined;
  return workspaces().find(item => item.id === target.workspaceId);
}

function routeOptions(target: WorkspaceActionTarget): { target: string } | undefined {
  return fleetActive() && target.deviceId ? { target: target.deviceId } : undefined;
}

function focus(target: WorkspaceActionTarget): void {
  selectWorkspace(target.workspaceId, fleetActive() ? { deviceId: target.deviceId } : undefined);
}

async function copyPath(path: string): Promise<void> {
  try {
    await Clipboard.writeText(path);
    pushToast(tr("shell.ws.pathCopied"), "success");
  } catch (error) {
    pushToast(tr("shell.ws.copyPathFailed", { error: errorText(error) }), "error");
  }
}

async function reveal(target: WorkspaceActionTarget): Promise<void> {
  try {
    await revealInExplorer(target.rootPath, target.workspaceId);
  } catch (error) {
    pushToast(tr("shell.ws.revealFailed", { error: errorText(error) }), "error");
  }
}

async function rename(target: WorkspaceActionTarget, name: string): Promise<boolean> {
  const next = name.trim();
  if (!next || next === target.name) return true;
  renameBusy.set(true);
  renameError.set("");
  try {
    if (loadedRecord(target)) {
      await renameWorkspace(target.workspaceId, next);
    } else {
      await invokeCommand<unknown>("update_workspace_info", { workspaceId: target.workspaceId, name: next }, routeOptions(target));
    }
    if (fleetActive()) void refreshFleetNavigator();
    return true;
  } catch (error) {
    const message = errorText(error);
    renameError.set(message);
    pushToast(message, "error");
    return false;
  } finally {
    renameBusy.set(false);
  }
}

async function close(target: WorkspaceActionTarget): Promise<void> {
  try {
    const record = loadedRecord(target);
    const deviceId = fleetActive() ? target.deviceId : "";
    if (record && (record.connectionId || isRemoteKind(target.kind, record))) {
      await closeWorkspaceRecord(target.workspaceId, deviceId);
    } else {
      await closeWorkspace(target.workspaceId, deviceId);
    }
  } catch (error) {
    pushToast(errorText(error), "error");
  }
}

async function executeAssistantAction(target: WorkspaceActionTarget & { action: "reset" | "delete" }): Promise<void> {
  if (assistantBusy()) return;
  assistantBusy.set(true);
  try {
    const command = target.action === "reset" ? "reset_assistant_workspace" : "delete_assistant_workspace";
    await invokeCommand<unknown>(command, { workspaceId: target.workspaceId }, routeOptions(target));
    pushToast(
      target.action === "reset"
        ? tr("shell.ws.assistantReset", { name: target.name })
        : tr("shell.ws.assistantDeleted", { name: target.name }),
      "success",
    );
    assistantTarget.set(null);
    if (fleetActive()) void refreshFleetNavigator();
    else await loadWorkspaces();
  } catch (error) {
    pushToast(errorText(error), "error");
  } finally {
    assistantBusy.set(false);
  }
}

async function runAssistantAction(): Promise<void> {
  const target = assistantTarget();
  if (!target) return;
  await executeAssistantAction(target);
}

/**
 * The workspace ⋯ menu: start work here, then rename and the path, then the
 * workspace's SSH connection, the assistant
 * reset/delete, then batch session management and Close last.
 */
export function workspaceMenuItems(target: WorkspaceActionTarget): DropdownMenuItem[] {
  const key = target.workspaceId;
  const assistant = isAssistant(target);
  const closeItem: DropdownMenuItem = {
    id: `workspace-close-${key}`,
    label: tr("nav.closeWorkspace"),
    icon: "close",
    danger: !assistant,
    accessibilityLabel: `workspace-menu-close-${key}`,
    onSelect: () => void close(target),
  };
  if (target.directoryUnavailable) return [closeItem];

  const record = loadedRecord(target);
  const remote = isRemoteKind(target.kind, record);
  const items: DropdownMenuItem[] = [
    {
      id: `workspace-new-terminal-${key}`,
      label: tr("shell.ws.newTerminal"),
      icon: "terminal-square",
      accessibilityLabel: `workspace-menu-new-terminal-${key}`,
      onSelect: () => {
        focus(target);
        navigateScene("terminal");
        void openTerminal(target.workspaceId);
      },
    },
    {
      // The explorer in the side pane, beside whatever scene is showing; it
      // follows the selected workspace (local, SSH or another device's).
      id: `workspace-browse-files-${key}`,
      label: tr("shell.ws.browseFiles"),
      icon: "folder",
      accessibilityLabel: `workspace-menu-browse-files-${key}`,
      onSelect: () => {
        focus(target);
        // A sidebar selection changes the primary workspace. Drop any
        // pending file path from a previously pinned secondary explorer.
        openInAuxPane("files", null, 0);
      },
    },
    {
      id: `workspace-rename-${key}`,
      label: tr("common.renameEllipsis"),
      icon: "edit",
      separator: true,
      accessibilityLabel: `workspace-menu-rename-${key}`,
      onSelect: () => {
        renameDraft.set(target.name);
        renameError.set("");
        renameTarget.set(target);
      },
    },
    {
      id: `workspace-copy-path-${key}`,
      label: tr("shell.ws.copyPath"),
      icon: "copy",
      accessibilityLabel: `workspace-menu-copy-path-${key}`,
      onSelect: () => void copyPath(target.rootPath),
    },
  ];
  if (!remote && sessionIsOnThisMachine(target)) {
    items.push({
      id: `workspace-reveal-${key}`,
      label: tr("workspace.reveal"),
      icon: "external-link",
      accessibilityLabel: `workspace-menu-reveal-${key}`,
      onSelect: () => void reveal(target),
    });
  }
  const connectionId = record?.connectionId ?? target.connectionId;
  if (connectionId) {
    const deviceId = fleetActive() ? target.deviceId : "";
    const host = (record?.sshHost ?? target.sshHost ?? "").trim() || undefined;
    const alias =
      remoteWorkspaceAliasOf({
        deviceId,
        kind: target.kind ?? record?.workspaceKind,
        connectionId,
        connectionName: record?.connectionName ?? target.connectionName,
        sshHost: host,
      }) ?? target.name;
    const connected = connectionStatusOf(connectionId, deviceId) === "connected";
    items.push(
      {
        id: `workspace-port-forward-${key}`,
        label: tr("nav.portForwardingEllipsis"),
        icon: "network",
        separator: true,
        accessibilityLabel: `workspace-menu-port-forward-${key}`,
        onSelect: () => void openPortForwardModal(connectionId, alias, deviceId),
      },
      {
        id: `workspace-ssh-${key}`,
        label: connected ? tr("nav.disconnectSsh") : tr("nav.manageSshConnection"),
        icon: "server",
        accessibilityLabel: `workspace-menu-ssh-${key}`,
        onSelect: () => {
          if (connected) {
            void disconnectSsh(connectionId, deviceId).catch(error => pushToast(errorText(error), "error"));
          } else {
            void openSshConnectionModal(connectionId, { deviceId });
          }
        },
      },
    );
  }
  // The workspace icon (on its own device) and file
  // transfer for an SSH workspace of this machine (the local side is a path here).
  items.push({
    id: `workspace-icon-${key}`,
    label: tr("workspaceIcon.menu"),
    icon: "palette",
    separator: true,
    accessibilityLabel: `workspace-menu-icon-${key}`,
    onSelect: () => void openWorkspaceIcon(target),
  });
  if (connectionId && transferAvailableHere(target)) {
    items.push(
      {
        id: `workspace-upload-${key}`,
        label: tr("transfer.uploadMenu"),
        icon: "upload",
        accessibilityLabel: `workspace-menu-upload-${key}`,
        onSelect: () => openTransfer(target, connectionId, "upload"),
      },
      {
        id: `workspace-download-${key}`,
        label: tr("transfer.downloadMenu"),
        icon: "download",
        accessibilityLabel: `workspace-menu-download-${key}`,
        onSelect: () => openTransfer(target, connectionId, "download"),
      },
    );
  }
  if (assistant) {
    items.push(
      {
        id: `workspace-reset-assistant-${key}`,
        label: tr("shell.ws.resetAssistant"),
        icon: "undo",
        separator: true,
        accessibilityLabel: `workspace-menu-reset-assistant-${key}`,
        onSelect: () => assistantTarget.set({ ...target, action: "reset" }),
      },
      {
        id: `workspace-delete-assistant-${key}`,
        label: tr("shell.ws.deleteAssistant"),
        icon: "trash",
        danger: true,
        confirmDelete: true,
        confirmAccessibilityLabel: "assistant-action-confirm",
        accessibilityLabel: `workspace-menu-delete-assistant-${key}`,
        onSelect: () => void executeAssistantAction({ ...target, action: "delete" }),
      },
    );
  }
  items.push(
    {
      id: `workspace-manage-sessions-${key}`,
      label: tr("sessionBatch.manage"),
      icon: "message-circle",
      separator: true,
      accessibilityLabel: `workspace-menu-manage-sessions-${key}`,
      onSelect: () => void openWorkspaceSessionBatch(target),
    },
    closeItem,
  );
  return items;
}

/** Rename and assistant reset/delete confirmations; mounted once by the shell. */
export function WorkspaceActionDialogs(): JSX.Element {
  const submitRename = async () => {
    const target = renameTarget();
    if (!target || renameBusy()) return;
    const next = renameDraft().trim();
    if (!next) return;
    if (next === target.name) {
      renameTarget.set(null);
      return;
    }
    const ok = await rename(target, next);
    if (ok && renameTarget()?.workspaceId === target.workspaceId) {
      renameTarget.set(null);
    }
  };
  return (
    <>
      <ModalDialog
        open={Boolean(renameTarget())}
        title={tr("shell.ws.renameTitle")}
        size="sm"
        accessibilityLabel="workspace-rename-modal"
        onClose={() => {
          if (!renameBusy()) renameTarget.set(null);
        }}
        footer={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Button
              label={tr("common.cancel")}
              variant="secondary"
              size="sm"
              disabled={renameBusy()}
              style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
              onPress={() => renameTarget.set(null)}
            />
            <Button
              label={tr("common.save")}
              variant="primary"
              size="sm"
              loading={renameBusy()}
              disabled={renameBusy() || !renameDraft().trim()}
              accessibilityLabel="workspace-rename-save"
              style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
              onPress={() => void submitRename()}
            />
          </View>
        }
      >
        <View style={{ gap: space.sm }}>
          <TextField
            autoFocus
            label={tr("shell.ws.nameLabel")}
            value={renameDraft()}
            disabled={renameBusy()}
            accessibilityLabel="workspace-rename-input"
            onChange={value => {
              renameDraft.set(value);
              if (renameError()) renameError.set("");
            }}
            onSubmit={() => void submitRename()}
          />
          <If when={renameError()}>
            {err => <FloatingNotice tone="danger" message={err()} />}
          </If>
        </View>
      </ModalDialog>
      <ModalDialog
        open={Boolean(assistantTarget())}
        title={
          assistantTarget()?.action === "delete"
            ? tr("shell.ws.deleteAssistantTitle", { name: assistantTarget()?.name ?? "" })
            : tr("shell.ws.resetAssistantTitle", { name: assistantTarget()?.name ?? "" })
        }
        size="sm"
        accessibilityLabel="assistant-action-modal"
        onClose={() => {
          if (!assistantBusy()) assistantTarget.set(null);
        }}
        footer={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Button
              label={tr("common.cancel")}
              variant="secondary"
              size="sm"
              disabled={assistantBusy()}
              style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
              onPress={() => assistantTarget.set(null)}
            />
            <Button
              label={assistantTarget()?.action === "delete" ? tr("common.delete") : tr("shell.ws.resetConfirm")}
              variant="danger"
              size="sm"
              loading={assistantBusy()}
              disabled={assistantBusy()}
              accessibilityLabel="assistant-action-confirm"
              style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
              onPress={() => void runAssistantAction()}
            />
          </View>
        }
      >
        <View style={{ gap: space.sm }}>
          <Text style={textStyle("body", { color: palette().textSecondary })}>
            {assistantTarget()?.action === "delete"
              ? tr("shell.ws.deleteAssistantMessage")
              : tr("shell.ws.resetAssistantMessage")}
          </Text>
          <Text
            style={{
              ...textStyle("mono", { color: palette().textMuted }),
              fontFamily: fontMono(),
              numberOfLines: 2,
              textOverflow: "ellipsis-middle",
            }}
          >
            {assistantTarget()?.rootPath ?? ""}
          </Text>
        </View>
      </ModalDialog>
      <WorkspaceIconDialog />
      <TransferDialog />
      <WorkspaceSessionBatchDialog />
    </>
  );
}

// ── wave22-p5: workspace icon ─────────────────────────────────────────────────
//
// The icon is the workspace's own record on its device: `get_workspace_icon`
// answers it with the glyphs that host offers (`supportedGlyphs`, an additive
// capability), and `set_workspace_icon` stores a choice against the revision
// read. Colors are not offered: state is the only color in this UI, so a
// choice keeps the color the record already has.

interface WorkspaceIconView {
  revision: number;
  color: string;
  glyph: string;
  supportedGlyphs: string[];
}

const iconTarget = signal<WorkspaceActionTarget | null>(null);
const iconView = signal<WorkspaceIconView | null>(null);
const iconChoice = signal("");
const iconBusy = signal(false);
const iconNotice = signal("");

/** A glyph id (the host's stable project categories) as the icon this UI draws for it. */
const GLYPH_ICONS: Record<string, IconName> = {
  default: "folder",
  code: "code",
  learning: "bulb",
  design: "palette",
  documents: "file-text",
  research: "search",
  web: "globe",
  mobile: "smartphone",
  games: "star",
  data: "database",
  business: "bar-chart",
  tools: "wrench",
  travel: "compass",
  food: "flame",
  fitness: "activity",
  music: "waveform",
  reading: "notes",
  home: "home",
  finance: "hash",
  photography: "image",
  pets: "sparkles",
  nature: "sun",
  shopping: "package",
  movies: "play",
};

export function defaultWorkspaceIcon(
  workspace: {
    kind?: string;
    workspaceKind?: string;
    sshHost?: string;
    connectionId?: string;
    remoteConnectionId?: string;
    connectionName?: string;
  },
  open = false,
): IconName {
  const kind = (workspace.kind ?? workspace.workspaceKind ?? "").toLowerCase();
  if (kind.includes("assistant")) return "agent";
  if (
    kind === "remote" ||
    kind.includes("ssh") ||
    kind.includes("remote") ||
    kind.includes("docker") ||
    kind.includes("container") ||
    kind.includes("wsl") ||
    Boolean(workspace.connectionId?.trim()) ||
    Boolean(workspace.remoteConnectionId?.trim()) ||
    Boolean(remoteWorkspaceAliasOf(workspace))
  ) {
    return "server";
  }
  return open ? "folder-open" : "folder";
}

export function workspaceGlyphIcon(glyph: string | undefined | null, fallback: IconName = "folder"): IconName {
  if (!glyph || glyph === "default") return fallback;
  return GLYPH_ICONS[glyph] ?? fallback;
}

function readIconSnapshot(raw: unknown): WorkspaceIconView | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const icon = (value.icon ?? {}) as Record<string, unknown>;
  return {
    revision: typeof icon.revision === "number" ? icon.revision : 0,
    color: typeof icon.color === "string" && icon.color ? icon.color : "default",
    glyph: typeof icon.glyph === "string" && icon.glyph ? icon.glyph : "default",
    supportedGlyphs: Array.isArray(value.supportedGlyphs) ? value.supportedGlyphs.map(String) : [],
  };
}

async function readIcon(target: WorkspaceActionTarget): Promise<void> {
  const answer = await invokeCommand<unknown>(
    "get_workspace_icon",
    { workspaceId: target.workspaceId },
    routeOptions(target),
  );
  const view = readIconSnapshot(answer);
  if (target !== iconTarget()) return;
  iconView.set(view);
  iconChoice.set(view?.glyph ?? "default");
}

export async function openWorkspaceIcon(target: WorkspaceActionTarget): Promise<void> {
  iconTarget.set(target);
  iconView.set(null);
  iconNotice.set("");
  if (isAssistant(target)) {
    iconChoice.set(assistantAvatarPreset(target.assistantAvatar));
    return;
  }
  try {
    await readIcon(target);
  } catch (error) {
    if (target === iconTarget()) iconNotice.set(errorText(error));
  }
}

function newRequestId(): string {
  const random = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID;
  return typeof random === "function" ? random() : `icon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function saveWorkspaceIcon(): Promise<void> {
  const target = iconTarget();
  const view = iconView();
  if (!target || iconBusy()) return;
  const assistant = isAssistant(target);
  if (!assistant && !view) return;
  iconBusy.set(true);
  iconNotice.set("");
  try {
    if (assistant) {
      await saveAssistantWorkspaceAvatar(target.workspaceId, iconChoice(), routeOptions(target));
    } else if (view) {
      await invokeCommand<unknown>(
        "set_workspace_icon",
        {
          workspaceId: target.workspaceId,
          expectedRevision: view.revision,
          requestId: newRequestId(),
          icon: { kind: "default", color: view.color, glyph: iconChoice() },
        },
        routeOptions(target),
      );
      if (fleetActive()) void refreshFleetNavigator();
      else void loadWorkspaces();
    }
    pushToast(tr("workspaceIcon.saved", { name: target.name }), "success");
    if (target === iconTarget()) iconTarget.set(null);
  } catch (error) {
    if (target !== iconTarget()) return;
    iconNotice.set(assistant && isCommandUnavailable(error, "set_assistant_identity")
      ? tr("assistants.store.identityNeedsHostUpdate")
      : errorText(error));
    if (!assistant) await readIcon(target).catch(() => undefined);
  } finally {
    iconBusy.set(false);
  }
}

function IconTile(props: { value: string; accessibilityLabel: string; children: JSX.Element }) {
  const selected = () => iconChoice() === props.value;
  return (
    <View
      role="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ selected: selected() }}
      hitSlop={touchSlop(space.x4l)}
      onPress={() => iconChoice.set(props.value)}
      style={{
        width: compactLayout() ? layout.touchTarget : space.x4l,
        height: compactLayout() ? layout.touchTarget : space.x4l,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radii.md,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: selected() ? palette().borderStrong : palette().borderSubtle,
        backgroundColor: selected() ? palette().panelHover : palette().canvas,
        cursor: "pointer",
        ...pressTransition(),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
      activeStyle={tactileActiveStyle(0.95)}
      focusVisibleStyle={focusRingStyle()}
    >
      {props.children}
    </View>
  );
}

function GlyphTile(props: { glyph: string }) {
  const iconName = () => {
    const target = iconTarget();
    return workspaceGlyphIcon(props.glyph, target ? defaultWorkspaceIcon(target, false) : "folder");
  };
  return (
    <IconTile value={props.glyph} accessibilityLabel={`workspace-icon-glyph-${props.glyph}`}>
      <Icon
        testID={`workspace-icon-glyph-icon-${props.glyph}-${iconName()}`}
        name={iconName()}
        size={20}
        color={iconChoice() === props.glyph ? palette().text : palette().textSecondary}
      />
    </IconTile>
  );
}

const ICON_SKELETON_TILES = Array.from({ length: 12 }, (_, idx) => idx);

function WorkspaceIconDialog(): JSX.Element {
  const assistant = () => isAssistant(iconTarget());
  const unsupported = () => iconView() !== null && (iconView()?.supportedGlyphs.length ?? 0) === 0;
  const loading = () => Boolean(iconTarget()) && !assistant() && iconView() === null && !iconNotice();
  const deviceName = () => {
    const target = iconTarget();
    return (target?.deviceId ? fleetDeviceById(target.deviceId)?.name : "") || "";
  };
  return (
    <ModalDialog
      open={Boolean(iconTarget())}
      title={tr("workspaceIcon.title", { name: iconTarget()?.name ?? "" })}
      size="md"
      accessibilityLabel="workspace-icon-modal"
      onClose={() => iconTarget.set(null)}
      footer={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            label={tr("common.cancel")}
            variant="secondary"
            size="sm"
            style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
            onPress={() => iconTarget.set(null)}
          />
          <Button
            label={tr("common.save")}
            variant="primary"
            size="sm"
            loading={iconBusy()}
            disabled={assistant()
              ? iconChoice() === iconTarget()?.assistantAvatar
              : !iconView() || unsupported() || iconChoice() === iconView()?.glyph}
            accessibilityLabel="workspace-icon-save"
            style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
            onPress={() => void saveWorkspaceIcon()}
          />
        </View>
      }
    >
      <View style={{ gap: space.md }}>
        <If when={assistant()}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Each of={ASSISTANT_AVATAR_PRESETS} key={preset => preset}>
              {preset => (
                <IconTile value={preset()} accessibilityLabel={`workspace-icon-avatar-${preset()}`}>
                  <If when={preset() === DEFAULT_ASSISTANT_AVATAR} else={<AssistantAvatar avatar={preset()} size={space.xxl} />}>
                    <Icon name="agent" size={space.xxl} color={palette().textSecondary} />
                  </If>
                </IconTile>
              )}
            </Each>
          </View>
          <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("workspaceIcon.hint")}</Text>
        </If>
        <If when={loading()}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Each of={ICON_SKELETON_TILES} key={idx => String(idx)}>
              {() => (
                <SkeletonBlock
                  width={compactLayout() ? layout.touchTarget : space.x4l}
                  height={compactLayout() ? layout.touchTarget : space.x4l}
                  borderRadius={radii.md}
                />
              )}
            </Each>
          </View>
        </If>
        <If when={unsupported()}>
          <Text style={textStyle("body", { color: palette().textSecondary })}>
            {deviceName() ? tr("workspaceIcon.updateDevice", { device: deviceName() }) : tr("workspaceIcon.updateHere")}
          </Text>
        </If>
        <If when={!unsupported() && iconView() !== null}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Each of={iconView()?.supportedGlyphs ?? []} key={glyph => glyph}>
              {glyph => <GlyphTile glyph={glyph()} />}
            </Each>
          </View>
          <Text style={textStyle("caption", { color: palette().textMuted })}>
            {tr("workspaceIcon.hint")}
          </Text>
        </If>
        <If when={iconNotice()}>
          {notice => <FloatingNotice tone="danger" message={notice()} />}
        </If>
      </View>
    </ModalDialog>
  );
}

// ── wave22-p5: file transfer for SSH workspaces ───────────────────────────────
//
// `remote_upload_from_local_path` / `remote_download_to_local_path` stream
// between the SSH host and a path on the machine that holds the connection, so
// they are offered only where that machine is the one this window runs on.
// Progress comes as `upload_progress` / `download_progress` events by transfer
// id, and `cancel_transfer` stops one at the next chunk.

type TransferDirection = "upload" | "download";

interface TransferTarget {
  workspace: WorkspaceActionTarget;
  connectionId: string;
  direction: TransferDirection;
}

const transferTarget = signal<TransferTarget | null>(null);
const transferLocal = signal("");
const transferRemote = signal("");
const transferId = signal("");
const transferProgress = signal<{ done: number; total: number } | null>(null);
const transferNotice = signal("");

/**
 * Whether SSH path transfer (`remote_upload_from_local_path` /
 * `remote_download_to_local_path`) is supported by the device that holds this
 * workspace's SSH connection. Desktop hosts serve it locally and over fleet
 * (picking the host-side folder via OS picker locally or the in-app host
 * directory browser on peers/web/phone); CLI peer hosts do not implement it.
 */
export function transferAvailableHere(target: WorkspaceActionTarget): boolean {
  if (!fleetActive() || !target.deviceId) return true;
  const device = fleetDeviceById(target.deviceId);
  if (!device) return true;
  return device.hostKind.toLowerCase() !== "cli";
}

function posixBase(path: string): string {
  const cleaned = path.replace(/\/+$/, "");
  return cleaned.slice(cleaned.lastIndexOf("/") + 1);
}

/** The last segment of a local path on any OS (`/` or `\`). */
function localBase(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, "");
  return cleaned.slice(Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\")) + 1);
}

function joinLocal(dir: string, name: string): string {
  const separator = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.endsWith("/") || dir.endsWith("\\") ? `${dir}${name}` : `${dir}${separator}${name}`;
}

function joinPosix(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

export function openTransfer(workspace: WorkspaceActionTarget, connectionId: string, direction: TransferDirection): void {
  transferTarget.set({ workspace, connectionId, direction });
  transferLocal.set("");
  transferRemote.set(workspace.rootPath);
  transferId.set("");
  transferProgress.set(null);
  transferNotice.set("");
}

async function chooseLocalFolder(): Promise<void> {
  const target = transferTarget();
  try {
    await pickDirectoryForDevice({
      title: tr("transfer.chooseFolder"),
      deviceId: target?.workspace.deviceId,
      initialPath: transferLocal().trim() || undefined,
      onSelect: picked => transferLocal.set(picked),
    });
  } catch (error) {
    transferNotice.set(errorText(error));
  }
}

let progressStops: Array<() => void> = [];

function followProgress(id: string): void {
  progressStops.forEach(stop => stop());
  const onProgress = (payload: Record<string, unknown> | null) => {
    if (!payload || payload.transferId !== id) return;
    const done = Number(payload.uploaded ?? payload.downloaded ?? 0);
    const total = Number(payload.total ?? 0);
    transferProgress.set({ done, total });
  };
  progressStops = [
    listenEvent<Record<string, unknown> | null>("upload_progress", onProgress),
    listenEvent<Record<string, unknown> | null>("download_progress", onProgress),
  ];
}

async function startTransfer(): Promise<void> {
  const target = transferTarget();
  const local = transferLocal().trim();
  const remote = transferRemote().trim();
  if (!target || !local || !remote || transferId()) return;
  const id = `transfer-${newRequestId()}`;
  transferId.set(id);
  transferProgress.set({ done: 0, total: 0 });
  transferNotice.set("");
  followProgress(id);
  const route = routeOptions(target.workspace);
  try {
    if (target.direction === "upload") {
      const remotePath = joinPosix(remote, localBase(local));
      await invokeRawCommand<unknown>(
        "remote_upload_from_local_path",
        { connectionId: target.connectionId, localPath: local, remotePath, transferId: id },
        route,
      );
      pushToast(tr("transfer.uploaded", { name: localBase(local) }), "success");
    } else {
      const localPath = joinLocal(local, posixBase(remote));
      await invokeRawCommand<unknown>(
        "remote_download_to_local_path",
        { connectionId: target.connectionId, remotePath: remote, localPath, transferId: id },
        route,
      );
      pushToast(tr("transfer.downloaded", { name: posixBase(remote) }), "success");
    }
    transferTarget.set(null);
  } catch (error) {
    if (isTransferCancelled(error)) transferTarget.set(null);
    else transferNotice.set(errorText(error));
  } finally {
    transferId.set("");
    progressStops.forEach(stop => stop());
    progressStops = [];
  }
}

async function cancelTransfer(): Promise<void> {
  const id = transferId();
  const target = transferTarget();
  if (!id || !target) {
    transferTarget.set(null);
    return;
  }
  try {
    await invokeRawCommand<unknown>("cancel_transfer", { transferId: id }, routeOptions(target.workspace));
  } catch (error) {
    if (transferId() === id) transferNotice.set(errorText(error));
  }
}

function progressPercent(): number {
  const progress = transferProgress();
  if (!progress || progress.total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((progress.done / progress.total) * 100)));
}

function progressText(): string {
  const progress = transferProgress();
  if (!progress) return "";
  if (progress.total <= 0) return tr("transfer.starting");
  const pct = tr("transfer.progress", { percent: progressPercent() });
  return `${pct} · ${formatBytes(progress.done)} / ${formatBytes(progress.total)}`;
}

function TransferDialog(): JSX.Element {
  const upload = () => transferTarget()?.direction === "upload";
  const running = () => transferId() !== "";
  const transferSubtitle = (): string | undefined => {
    const deviceId = transferTarget()?.workspace.deviceId;
    if (!fleetActive() || !deviceId) return undefined;
    const dev = fleetDeviceById(deviceId);
    if (dev && !dev.isClientDevice && dev.name) {
      return tr("ssh.deviceWorkspaceSubtitle", { device: dev.name });
    }
    return undefined;
  };
  return (
    <ModalDialog
      open={Boolean(transferTarget())}
      title={upload() ? tr("transfer.uploadTitle", { name: transferTarget()?.workspace.name ?? "" }) : tr("transfer.downloadTitle", { name: transferTarget()?.workspace.name ?? "" })}
      subtitle={transferSubtitle()}
      size="md"
      accessibilityLabel="workspace-transfer-modal"
      closeOnBackdropPress={!running()}
      onClose={() => {
        if (running()) void cancelTransfer();
        else transferTarget.set(null);
      }}
      footer={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            label={running() ? tr("transfer.stop") : tr("common.cancel")}
            variant="secondary"
            size="sm"
            accessibilityLabel="workspace-transfer-cancel"
            style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
            onPress={() => void cancelTransfer()}
          />
          <Button
            label={upload() ? tr("transfer.upload") : tr("transfer.download")}
            variant="primary"
            size="sm"
            loading={running()}
            disabled={running() || !transferLocal().trim() || !transferRemote().trim()}
            accessibilityLabel="workspace-transfer-start"
            style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
            onPress={() => void startTransfer()}
          />
        </View>
      }
    >
      <View style={{ gap: space.md }}>
        <TextField
          label={upload() ? tr("transfer.localSource") : tr("transfer.localFolder")}
          hint={upload() ? tr("transfer.localSourceHint") : undefined}
          value={transferLocal()}
          monospace={true}
          disabled={running()}
          accessibilityLabel="workspace-transfer-local"
          onChange={value => transferLocal.set(value)}
          onSubmit={() => void startTransfer()}
          trailing={
            <IconButton
              icon="folder-open"
              size="sm"
              disabled={running()}
              tooltip={tr("transfer.chooseFolder")}
              accessibilityLabel="workspace-transfer-choose"
              onPress={() => void chooseLocalFolder()}
            />
          }
        />
        <TextField
          label={upload() ? tr("transfer.remoteFolder") : tr("transfer.remoteSource")}
          value={transferRemote()}
          monospace={true}
          disabled={running()}
          accessibilityLabel="workspace-transfer-remote"
          onChange={value => transferRemote.set(value)}
          onSubmit={() => void startTransfer()}
        />
        <If when={progressText()}>
          <View style={{ gap: space.xs }}>
            <If when={(transferProgress()?.total ?? 0) > 0}>
              <View
                style={{
                  height: 4,
                  borderRadius: radii.pill,
                  backgroundColor: palette().surfaceTertiary,
                  overflow: "hidden",
                }}
              >
                <View
                  style={{
                    width: `${progressPercent()}%`,
                    height: "100%",
                    borderRadius: radii.pill,
                    backgroundColor: palette().accent,
                  }}
                />
              </View>
            </If>
            <Text style={{ ...textStyle("caption", { color: palette().textMuted, tabular: true }) }}>{progressText()}</Text>
          </View>
        </If>
        <If when={transferNotice()}>
          {notice => <FloatingNotice tone="danger" message={notice()} />}
        </If>
      </View>
    </ModalDialog>
  );
}

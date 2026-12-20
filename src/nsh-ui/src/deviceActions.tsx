// A device's own actions, offered by its row in the session tree (sidebar and
// phone session list): new workspace or terminal there, its SSH connections and
// settings, renaming, the jobs this computer sent, and what to run when it
// needs an update. What the account's devices are and what they allow is the
// backend's (the fleet navigator row and its action gates, and
// `fleet_device_detail` for the update instructions).

import { Clipboard, signal, Text, View, type JSX } from "nsh";
import { entryDeviceId, fleetActive, invokeCommand } from "./bridge";
import { fleetDeviceById } from "./fleetStore";
import { isCommandUnavailable } from "./hostCommands";
import { localizeHostError, tr } from "./i18n";
import { removeAccountDevice, saveDeviceAlias } from "./accountDevicesStore";
import { controllerPort } from "./controller/controllerPort";
import type { DeviceTreeNode } from "./deviceTree";
import { DeviceJobsSheet, deviceJobsAvailable, openDeviceJobs } from "./scenes/DeviceJobsPanel";
import { canOpenRemoteDesktop, openRemoteDesktop, remoteDesktopDeviceId } from "./remoteDesktopStore";
import { openNewWorkspaceModal, openSshConnectionModal } from "./sshRemoteStore";
import { activeWorkspaceId, navigateScene, selectDeviceContext } from "./state";
import { openTerminal } from "./terminalStore";
import { compactLayout, layout, palette, radii, space, textStyle } from "./theme";
import { deviceException, stateColor } from "./ui/fleet";
import { ModalDialog, pushToast, type DropdownMenuItem } from "./ui/overlays";
import { Button, TextField } from "./ui/primitives";

/** `fleet_device_detail`'s update block (served by newer entries; every field optional). */
interface DeviceUpdate {
  version?: string;
  command?: string;
}

const renameTarget = signal<{ deviceId: string; name: string } | null>(null);
const renameDraft = signal("");
const updateTarget = signal<{ deviceId: string; name: string; reason?: string } | null>(null);
const updateDetail = signal<DeviceUpdate | null>(null);
const detailUnsupportedEntries = new Set<string>();
const checkingDeviceUpdates = signal<ReadonlySet<string>>(new Set());

/** Opens the shared device rename dialog for `deviceId` (mounted by `DeviceActionDialogs`). */
export function openRenameDevice(deviceId: string, name: string): void {
  renameDraft.set(name);
  renameTarget.set({ deviceId, name });
}

async function onDevice(node: DeviceTreeNode): Promise<void> {
  if (fleetActive() && node.deviceId) await selectDeviceContext(node.deviceId);
}

function offline(node: DeviceTreeNode): boolean {
  return deviceException(node.state) === "offline";
}

/** Whether the device may get a new workspace (its action gate, else: it answers). */
export function deviceCanCreateWorkspace(node: DeviceTreeNode): { allowed: boolean; reason?: string } {
  const gate = fleetDeviceById(node.deviceId)?.actions?.createWorkspace;
  return gate ?? { allowed: !offline(node) };
}

/** Opens the new-workspace sheet (folder, SSH, container, WSL) on the device. */
export async function newWorkspaceOn(node: DeviceTreeNode): Promise<void> {
  const deviceId = fleetActive() ? node.deviceId : "";
  await onDevice(node);
  await openNewWorkspaceModal({ deviceId });
}

async function newTerminalOn(node: DeviceTreeNode): Promise<void> {
  await onDevice(node);
  await openTerminal(activeWorkspaceId());
  navigateScene("terminal");
}

function settingsOf(node: DeviceTreeNode): void {
  void onDevice(node).then(() => navigateScene("settings"));
}

function copyDeviceId(deviceId: string): void {
  void Clipboard.writeText(deviceId).then(
    () => pushToast(tr("device.idCopied"), "success"),
    () => pushToast(tr("error.unsupported"), "error"),
  );
}

async function openUpdate(node: DeviceTreeNode): Promise<void> {
  updateDetail.set(null);
  updateTarget.set({ deviceId: node.deviceId, name: node.name, reason: fleetDeviceById(node.deviceId)?.stateReason });
  const entryKey = entryDeviceId() ?? "default";
  if (!fleetActive() || detailUnsupportedEntries.has(entryKey)) return;
  try {
    const answer = await invokeCommand<{ update?: DeviceUpdate }>("fleet_device_detail", { deviceId: node.deviceId });
    if (updateTarget()?.deviceId === node.deviceId) updateDetail.set(answer?.update ?? null);
  } catch (error) {
    if (isCommandUnavailable(error, "fleet_device_detail")) detailUnsupportedEntries.add(entryKey);
    else console.warn(`fleet_device_detail failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkDeviceUpdate(deviceId: string): Promise<void> {
  if (checkingDeviceUpdates().has(deviceId)) return;
  checkingDeviceUpdates.update(ids => new Set([...ids, deviceId]));
  try {
    const result = await invokeCommand<{ currentVersion: string; latestVersion: string | null }>(
      "fleet_check_peer_update", { deviceId },
    );
    if (result.latestVersion) {
      pushToast(tr("shell.updates.available", { version: result.latestVersion }), "info");
    } else {
      pushToast(tr("shell.updates.upToDate", { version: result.currentVersion }), "success");
    }
  } catch (error) {
    pushToast(tr("shell.updates.failed", { error: localizeHostError(error) }), "error");
  } finally {
    checkingDeviceUpdates.update(ids => {
      const remaining = new Set(ids);
      remaining.delete(deviceId);
      return remaining;
    });
  }
}

/** The device row's ⋯ menu. */
export function deviceMenuItems(node: DeviceTreeNode): DropdownMenuItem[] {
  const id = node.deviceId || "local";
  const unreachable = deviceException(node.state) !== null;
  const controller = controllerPort();
  const thisDesktop = !controller && node.isClient;
  const desktopAvailable = canOpenRemoteDesktop();
  const desktopId = remoteDesktopDeviceId(id);
  const desktopDisabled = !desktopAvailable || !desktopId || unreachable || thisDesktop;
  const create = deviceCanCreateWorkspace(node);
  const items: DropdownMenuItem[] = [];
  if (deviceException(node.state) === "update_required") {
    items.push({
      id: `device-update-${id}`,
      label: tr("device.updateNeeded"),
      icon: "download",
      accessibilityLabel: `device-update-${id}`,
      onSelect: () => void openUpdate(node),
    });
  }
  const checkUpdate = fleetDeviceById(node.deviceId)?.actions?.checkUpdate;
  if (checkUpdate) {
    const checking = checkingDeviceUpdates().has(node.deviceId);
    items.push({
      id: `device-check-update-${id}`,
      accessibilityLabel: `device-check-update-${id}`,
      label: tr(checking ? "shell.updates.checking" : "shell.updates.check"),
      icon: "refresh",
      disabled: checking || !checkUpdate.allowed,
      hint: checkUpdate.reason === "device_offline" ? tr("state.offline")
        : checkUpdate.reason === "device_update_required" ? tr("device.updateNeeded") : undefined,
      onSelect: () => void checkDeviceUpdate(node.deviceId),
    });
  }
  items.push(
    {
      id: `device-new-workspace-${id}`,
      label: tr("device.newWorkspace"),
      icon: "folder-plus",
      accessibilityLabel: `device-new-workspace-${id}`,
      disabled: !create.allowed,
      hint: create.allowed ? undefined : create.reason,
      separator: items.length > 0,
      onSelect: () => void newWorkspaceOn(node),
    },
    {
      id: `device-new-terminal-${id}`,
      label: tr("device.newTerminal"),
      icon: "terminal",
      accessibilityLabel: `device-new-terminal-${id}`,
      disabled: unreachable,
      onSelect: () => void newTerminalOn(node),
    },
    {
      id: `device-ssh-${id}`,
      label: tr("device.ssh"),
      icon: "server",
      accessibilityLabel: `device-ssh-${id}`,
      disabled: unreachable,
      onSelect: () => void openSshConnectionModal(undefined, { deviceId: fleetActive() ? node.deviceId : "" }),
    },
    {
      id: `device-remote-desktop-${id}`,
      label: tr("device.remoteDesktop"),
      icon: "monitor",
      accessibilityLabel: `device-remote-desktop-${id}`,
      disabled: desktopDisabled,
      hint: !desktopAvailable ? tr("remoteDesktop.error.desktopControllerRequired")
        : thisDesktop ? tr("device.thisDevice") : undefined,
      onSelect: desktopDisabled ? undefined : () => openRemoteDesktop(desktopId, node.name),
    },
  );
  if (desktopAvailable) {
    items.push({
      id: `device-view-desktop-${id}`,
      label: tr("device.viewDesktop"),
      icon: "eye",
      accessibilityLabel: `device-view-desktop-${id}`,
      disabled: desktopDisabled,
      hint: thisDesktop ? tr("device.thisDevice") : undefined,
      onSelect: desktopDisabled ? undefined : () => openRemoteDesktop(desktopId, node.name, { viewOnly: true }),
    });
  }
  if (!controllerPort() && !compactLayout()) {
    items.push(
      {
        id: `device-overview-${id}`, icon: "home", label: tr("nav.overview"),
        accessibilityLabel: `device-overview-${id}`, disabled: unreachable, separator: true,
        onSelect: async () => { await onDevice(node); navigateScene("overview"); },
      },
      {
        id: `device-task-board-${id}`, icon: "calendar", label: tr("nav.routines"),
        accessibilityLabel: `device-task-board-${id}`, disabled: unreachable,
        onSelect: async () => { await onDevice(node); navigateScene("task-board"); },
      },
    );
  }
  // The jobs this computer sent: controller-local commands, so only this desktop draws them.
  if ((node.isClient || !fleetActive()) && !controllerPort() && !compactLayout() && deviceJobsAvailable()) {
    items.push({
      id: `device-jobs-${id}`,
      label: tr("deviceJobs.title"),
      icon: "inbox",
      accessibilityLabel: `device-jobs-${id}`,
      onSelect: () => openDeviceJobs(),
    });
  }
  items.push({
    id: `device-settings-${id}`,
    label: tr("device.settingsFor", { device: node.name }),
    icon: "settings",
    accessibilityLabel: `device-settings-${id}`,
    disabled: offline(node),
    separator: true,
    onSelect: () => settingsOf(node),
  });
  if (fleetActive() && node.deviceId) {
    items.push(
      {
        id: `device-rename-${id}`,
        label: tr("device.menuRename"),
        icon: "edit",
        accessibilityLabel: `device-menu-rename-${id}`,
        onSelect: () => openRenameDevice(node.deviceId, node.name),
      },
      {
        id: `device-copy-id-${id}`,
        label: tr("device.copyId"),
        icon: "copy",
        accessibilityLabel: `device-menu-copy-id-${id}`,
        onSelect: () => copyDeviceId(node.deviceId),
      },
    );
    if (!node.isClient) {
      items.push({
        id: `device-remove-${id}`,
        label: tr("device.remove"),
        icon: "trash",
        danger: true,
        separator: true,
        confirmDelete: true,
        confirmAccessibilityLabel: `device-remove-confirm-${id}`,
        accessibilityLabel: `device-menu-remove-${id}`,
        onSelect: () => void removeAccountDevice(node.deviceId, node.name),
      });
    }
  }
  return items;
}

export function DeviceRenameDialog(): JSX.Element {
  const canSave = () => {
    const target = renameTarget();
    const trimmed = renameDraft().trim();
    return Boolean(target) && trimmed.length > 0 && trimmed !== target!.name;
  };
  const submit = () => {
    const target = renameTarget();
    if (!target || !canSave()) return;
    const nextName = renameDraft().trim();
    renameTarget.set(null);
    void saveDeviceAlias(target.deviceId, nextName);
  };
  return (
    <ModalDialog
      open={renameTarget() !== null}
      size="sm"
      title={tr("device.menuRename")}
      onClose={() => renameTarget.set(null)}
      footer={
        <>
          <Button label={tr("common.cancel")} variant="secondary" size="sm" onPress={() => renameTarget.set(null)} />
          <Button
            label={tr("common.save")}
            variant="primary"
            size="sm"
            disabled={!canSave()}
            accessibilityLabel="device-rename-save"
            onPress={submit}
          />
        </>
      }
    >
      <TextField
        value={renameDraft()}
        onChange={value => renameDraft.set(value)}
        onSubmit={submit}
        accessibilityLabel="device-rename-field"
        autoFocus
      />
    </ModalDialog>
  );
}

function UpdateDialog(): JSX.Element {
  const copy = (command: string) => {
    void Clipboard.writeText(command).then(
      () => pushToast(tr("device.commandCopied"), "success"),
      () => pushToast(tr("error.unsupported"), "error"),
    );
  };
  return (
    <ModalDialog
      open={updateTarget() !== null}
      size="sm"
      title={updateTarget()?.name ?? ""}
      accessibilityLabel="device-update-dialog"
      onClose={() => updateTarget.set(null)}
      footer={<Button label={tr("common.close")} variant="secondary" size="sm" onPress={() => updateTarget.set(null)} />}
    >
      <View style={{ gap: space.md }}>
        <Text style={textStyle("body", { color: stateColor("needs_you") })}>
          {updateDetail()?.version
            ? tr("device.needsVersion", { version: updateDetail()!.version! })
            : updateTarget()?.reason || tr("device.updateNeeded")}
        </Text>
        <If when={updateDetail()?.command ?? ""}>
          {command => (
            <View style={{ gap: space.xs }}>
              <Text style={textStyle("caption")}>{tr("device.runCommand")}</Text>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingVertical: space.chip,
                  paddingHorizontal: space.sm,
                  borderRadius: radii.sm,
                  backgroundColor: palette().surfaceTertiary,
                }}
              >
                <Text style={{ ...textStyle("mono"), flex: 1, minWidth: 0, userSelect: "text" }}>{command()}</Text>
                <Button
                  label={tr("common.copy")}
                  leadingIcon="copy"
                  variant="ghost"
                  size={compactLayout() ? "md" : "xs"}
                  accessibilityLabel="device-copy-update-command"
                  style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
                  onPress={() => copy(command())}
                />
              </View>
            </View>
          )}
        </If>
      </View>
    </ModalDialog>
  );
}

/** The dialogs the device menu opens; mounted once by the shell. */
export function DeviceActionDialogs(): JSX.Element {
  return (
    <>
      <DeviceRenameDialog />
      <UpdateDialog />
      <If when={!controllerPort()}>
        <DeviceJobsSheet />
      </If>
    </>
  );
}

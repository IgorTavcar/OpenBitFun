// Session actions (visual spec §4.5 `session.*`, ux-redesign §3.3 and §3.6):
// the ⋯ menu a session row in All sessions and the session header share, and
// the rename and delete dialogs it opens. One target names the session
// anywhere on the account: its device, workspace and id.
//
// Display only: every action is one backend command, routed to the device that
// owns the session (`fleet_call` by the session's owner key, or the explicit
// target). A session in the open workspace goes through the same `state.ts`
// actions the session view uses, so the open catalogue updates in place; any
// other row calls the command and lets the next index event redraw it. "Show
// storage folder" opens a file manager, so it is offered only for a session on
// the machine this window runs on, and says why otherwise.

import { Clipboard, signal, Text, View, type JSX } from "nsh";
import { backendConnection, entryDeviceId, fleetActive, invokeCommand, localTextFileExport, windowShellId } from "../bridge";
import { forgetComposerDraft } from "../composerDraftStore";
import { controllerPort } from "../controller/controllerPort";
import { refreshLoadedWorkspacePage } from "../deviceTree";
import { fleetDeviceById, refreshFleetNavigator } from "../fleetStore";
import { localizeHostError, tr } from "../i18n";
import {
  activeWorkspaceId,
  activeWorkspaceKey,
  archiveSessionRow,
  deleteSessionRow,
  applySessionArchive,
  patchSessionTitle,
  removeSessionFromEvent,
  navigateScene,
  renameSession,
  sessionKey,
  sessions,
} from "../state";
import { openSplitPane } from "../splitSessionStore";
import { compactLayout, palette, space, textStyle } from "../theme";
import { FloatingNotice, ModalDialog, pushToast, type DropdownMenuItem } from "./overlays";
import { notifyExternalSessionPreferencesChanged } from "../externalSessionHistory";
import { Button, TextField } from "./primitives";

/** A session anywhere on the account. `deviceId` is `""` on a backend without the fleet layer. */
export interface SessionActionTarget {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  title: string;
  archived?: boolean;
  followsSource?: boolean;
}

const renameTarget = signal<SessionActionTarget | null>(null);
const renameDraft = signal("");
const renameBusy = signal(false);
const renameError = signal("");

function errorText(error: unknown): string {
  return localizeHostError(error instanceof Error ? error.message : String(error ?? ""));
}

/** Whether the session is a row of the open workspace's catalogue (the session view's own list). */
function inOpenCatalogue(target: SessionActionTarget): boolean {
  if (!target.workspaceId || target.workspaceId !== activeWorkspaceId()) return false;
  if (fleetActive() && (activeWorkspaceKey()?.deviceId ?? "") !== target.deviceId) return false;
  return sessions().some(row => row.sessionId === target.sessionId);
}

function routeOptions(target: SessionActionTarget): { target: string } | undefined {
  return fleetActive() && target.deviceId ? { target: target.deviceId } : undefined;
}

/** After a change to a row outside the open catalogue: the navigator answers the new state. */
function afterRemoteChange(): void {
  if (fleetActive()) void refreshFleetNavigator();
}

/**
 * Whether the session's folder is on the machine this window runs on. A
 * browser or phone has no file manager for it, and on a fleet entry only this
 * device's sessions qualify.
 */
export function sessionIsOnThisMachine(target: Pick<SessionActionTarget, "deviceId">): boolean {
  if (controllerPort() || windowShellId() === "browser") return false;
  if (!fleetActive() || !target.deviceId) return true;
  return target.deviceId === entryDeviceId() || fleetDeviceById(target.deviceId)?.isClientDevice === true;
}

export async function setSessionArchived(target: SessionActionTarget, archived: boolean): Promise<void> {
  try {
    if (inOpenCatalogue(target)) {
      if (!await archiveSessionRow(target.sessionId, archived)) return;
    } else {
      await invokeCommand<unknown>(
        archived ? "archive_session" : "unarchive_session",
        { session_id: target.sessionId, workspace_id: target.workspaceId },
        routeOptions(target),
      );
      applySessionArchive(target.sessionId, target, archived);
      afterRemoteChange();
    }
    refreshLoadedWorkspacePage(target.deviceId, target.workspaceId);
    pushToast(
      archived
        ? tr("session.archivedToast", { title: target.title })
        : tr("session.restoredToast", { title: target.title }),
      "info",
    );
  } catch (error) {
    pushToast(errorText(error), "error");
  }
}

async function performRenameSessionTarget(target: SessionActionTarget, next: string): Promise<void> {
  if (!next || next === target.title) return;
  if (inOpenCatalogue(target)) {
    if (!await renameSession(target.sessionId, next)) return;
  } else {
    await invokeCommand<unknown>(
      "update_session_title",
      { sessionId: target.sessionId, title: next, workspaceId: target.workspaceId },
      routeOptions(target),
    );
    patchSessionTitle(target.sessionId, next, target.deviceId, target.workspaceId);
    afterRemoteChange();
  }
  refreshLoadedWorkspacePage(target.deviceId, target.workspaceId);
}

export async function renameSessionTarget(target: SessionActionTarget, name: string): Promise<void> {
  const next = name.trim();
  if (!next || next === target.title) return;
  try {
    await performRenameSessionTarget(target, next);
  } catch (error) {
    pushToast(errorText(error), "error");
  }
}

export async function deleteSessionTarget(target: SessionActionTarget): Promise<void> {
  const connection = backendConnection();
  try {
    if (inOpenCatalogue(target)) {
      if (!await deleteSessionRow(target.sessionId)) return;
    } else {
      await invokeCommand<unknown>(
        "delete_persisted_session",
        { session_id: target.sessionId, workspace_id: target.workspaceId },
        routeOptions(target),
      );
      forgetComposerDraft(sessionKey(target.sessionId, target.deviceId), connection);
      removeSessionFromEvent(target.sessionId, target.deviceId);
      afterRemoteChange();
      if (target.followsSource) notifyExternalSessionPreferencesChanged(target.deviceId);
    }
    refreshLoadedWorkspacePage(target.deviceId, target.workspaceId);
  } catch (error) {
    pushToast(errorText(error), "error");
  }
}

function copySessionId(target: SessionActionTarget): void {
  void Clipboard.writeText(target.sessionId).then(
    () => pushToast(tr("session.idCopied"), "success"),
    () => pushToast(tr("error.unsupported"), "error"),
  );
}

async function revealSessionStorage(target: SessionActionTarget): Promise<void> {
  try {
    await invokeCommand<unknown>(
      "reveal_session_storage_directory",
      { workspace_id: target.workspaceId, session_id: target.sessionId },
    );
  } catch (error) {
    pushToast(tr("shell.session.openStorageFailed", { error: errorText(error) }), "error");
  }
}

function sessionMarkdownFileName(target: SessionActionTarget): string {
  const title = Array.from(target.title || target.sessionId)
    .map(char => char < " " || '\\/:*?"<>|'.includes(char) ? " " : char)
    .join("").replace(/\s+/g, " ").trim();
  const stem = Array.from(title || "session").slice(0, 60).join("").trimEnd();
  const stamp = new Date().toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "-");
  return `${stem}_${stamp}.md`;
}

/** The owning runtime renders the conversation. Only this controller saves it. */
async function exportSessionMarkdown(target: SessionActionTarget): Promise<void> {
  try {
    const exporter = localTextFileExport();
    if (!exporter) throw new Error(tr("error.unsupported"));
    const text = await invokeCommand<string>(
      "render_session_markdown",
      { session_id: target.sessionId, workspace_id: target.workspaceId },
      routeOptions(target),
    );
    const fileName = sessionMarkdownFileName(target);
    const outcome = await exporter.run({
      title: tr("shell.session.exportMarkdown"), fileName, text, mimeType: "text/markdown",
    });
    if (outcome === "cancelled") return;
    if (outcome === "started") {
      pushToast(tr("files.downloadStarted", { name: fileName }), "info");
    } else {
      pushToast(tr("shell.session.exported", { title: target.title }), "success");
    }
  } catch (error) {
    pushToast(tr("shell.session.exportFailed", { error: errorText(error) }), "error");
  }
}

export function openSessionRename(target: SessionActionTarget): void {
  renameDraft.set(target.title);
  renameError.set("");
  renameTarget.set(target);
}

/**
 * The session ⋯ menu: Rename…, Archive (Restore when archived), Copy session
 * ID, Export as Markdown, Show storage folder, then Delete… last (spec §3 Menus).
 * `omit` drops items a surface already offers elsewhere.
 */
export function sessionMenuItems(
  target: SessionActionTarget,
  options?: { omit?: ReadonlyArray<"rename" | "archive" | "delete" | "split"> },
): DropdownMenuItem[] {
  const omit = new Set(options?.omit ?? []);
  const key = target.sessionId;
  const local = sessionIsOnThisMachine(target);
  const items: DropdownMenuItem[] = [];
  if (!omit.has("split") && !compactLayout()) {
    items.push({
      id: `session-split-${key}`,
      label: tr("sessions.openInSplit"),
      icon: "columns",
      accessibilityLabel: `session-menu-split-${key}`,
      onSelect: () => {
        openSplitPane({
          sessionId: target.sessionId,
          deviceId: target.deviceId,
          workspaceId: target.workspaceId,
        });
        navigateScene("sessions");
      },
    });
  }
  if (!omit.has("rename")) {
    items.push({
      id: `session-rename-${key}`,
      label: tr("session.rename"),
      icon: "edit",
      accessibilityLabel: `session-menu-rename-${key}`,
      onSelect: () => openSessionRename(target),
    });
  }
  if (!omit.has("archive")) {
    items.push({
      id: `session-archive-${key}`,
      label: target.archived ? tr("sessions.restore") : tr("session.archive"),
      icon: target.archived ? "undo" : "layers",
      accessibilityLabel: `session-menu-archive-${key}`,
      onSelect: () => void setSessionArchived(target, !target.archived),
    });
  }
  items.push(
    {
      id: `session-copy-id-${key}`,
      label: tr("session.copyId"),
      icon: "copy",
      separator: items.length > 0,
      accessibilityLabel: `session-menu-copy-id-${key}`,
      onSelect: () => copySessionId(target),
    },
    {
      id: `session-export-${key}`,
      label: tr("shell.session.exportMarkdown"),
      icon: "download",
      accessibilityLabel: `session-menu-export-${key}`,
      onSelect: () => void exportSessionMarkdown(target),
    },
    {
      id: `session-storage-${key}`,
      label: tr("session.revealStorage"),
      icon: "folder-open",
      disabled: !local,
      tooltip: local ? undefined : tr("session.revealOnlyHere"),
      accessibilityLabel: `session-menu-storage-${key}`,
      onSelect: () => void revealSessionStorage(target),
    },
  );
  if (!omit.has("delete")) {
    items.push({
      id: `session-delete-${key}`,
      label: tr(target.followsSource ? "sessions.externalHistoryRemove" : "session.delete"),
      icon: "trash",
      danger: true,
      separator: true,
      confirmDelete: true,
      confirmAccessibilityLabel: "session-delete-confirm",
      cancelAccessibilityLabel: "session-delete-cancel",
      accessibilityLabel: `session-menu-delete-${key}`,
      onSelect: () => void deleteSessionTarget(target),
    });
  }
  return items;
}

/** The rename dialog the session menu opens; mounted once by the shell. */
export function SessionActionDialogs(): JSX.Element {
  const closeRename = () => {
    if (renameBusy()) return;
    renameError.set("");
    renameTarget.set(null);
  };
  const submitRename = () => {
    const target = renameTarget();
    const next = renameDraft().trim();
    if (!target || !next || renameBusy()) return;
    renameBusy.set(true);
    renameError.set("");
    void performRenameSessionTarget(target, next)
      .then(() => {
        renameTarget.set(null);
      })
      .catch(error => {
        renameError.set(errorText(error));
      })
      .finally(() => {
        renameBusy.set(false);
      });
  };
  return (
    <ModalDialog
      open={Boolean(renameTarget())}
      title={tr("session.renameTitle")}
      size="sm"
      accessibilityLabel="session-rename-modal"
      onClose={closeRename}
      footer={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button label={tr("common.cancel")} variant="secondary" size="sm" onPress={closeRename} />
          <Button
            label={tr("common.save")}
            variant="primary"
            size="sm"
            loading={renameBusy()}
            disabled={!renameDraft().trim()}
            accessibilityLabel="session-rename-save"
            onPress={submitRename}
          />
        </View>
      }
    >
      <View style={{ gap: space.sm }}>
        <TextField
          autoFocus
          label={tr("session.nameLabel")}
          value={renameDraft()}
          accessibilityLabel="session-rename-input"
          onChange={value => {
            renameDraft.set(value);
            if (renameError()) renameError.set("");
          }}
          onSubmit={() => submitRename()}
        />
        <If when={renameError()}>
          {error => <FloatingNotice tone="danger" message={error()} />}
        </If>
      </View>
    </ModalDialog>
  );
}

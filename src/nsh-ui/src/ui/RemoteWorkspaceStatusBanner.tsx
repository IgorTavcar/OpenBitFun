// Remote workspace link banner shared across Sessions, Files, Git, and Terminal.
// Kept separate from `SshWorkspaceModals.tsx` so scenes never pull the heavy
// SSH modal forms into the initial startup bundle.

import type { WorkspaceRecord } from "../api";
import { localizeHostError, tr } from "../i18n";
import {
  remoteLinkAttemptOf,
  remoteLinkErrorOf,
  remoteLinkStateOf,
  remoteWorkspaceAliasOf,
  resolvedConnectionIdOf,
  retryRemoteWorkspace,
} from "../sshRemoteStore";
import { activeWorkspace } from "../state";
import { compactLayout } from "../theme";
import { FloatingNotice } from "./overlays";
import { Button } from "./primitives";

/**
 * The active remote workspace's link, said where the work happens: Sessions,
 * Files, Git, and Terminal show it above their content while the transport is
 * down, being restored, or waiting for credentials. Nothing shows while it is connected.
 */
export function RemoteWorkspaceStatusBanner(props: {
  compact?: boolean;
  workspace?: () => WorkspaceRecord | null;
} = {}) {
  const workspace = () => (props.workspace ? props.workspace() : activeWorkspace());
  const state = () => remoteLinkStateOf(workspace());
  const visible = () => {
    const current = state();
    return (
      current === "offline" ||
      current === "reconnecting" ||
      current === "auth-required" ||
      current === "host-outdated"
    );
  };
  const isWarning = () => state() === "reconnecting" || state() === "host-outdated";
  const host = () => {
    const ws = workspace();
    return remoteWorkspaceAliasOf(ws) || resolvedConnectionIdOf(ws) || ws?.name || "";
  };
  const detail = () => remoteLinkErrorOf(workspace());
  const headline = () => {
    if (state() === "reconnecting") {
      const attempt = remoteLinkAttemptOf(workspace());
      return attempt > 1
        ? tr("ssh.link.reconnectingAttempt", { host: host(), attempt: String(attempt) })
        : tr("ssh.link.reconnecting", { host: host() });
    }
    return tr(state() === "auth-required" ? "ssh.link.authRequired"
      : state() === "host-outdated" ? "ssh.link.hostOutdated" : "ssh.link.offline", { host: host() });
  };
  return (
    <If when={visible()}>
      <FloatingNotice persistent group={`remote-link-${workspace()?.id}`} icon="server" tone={isWarning() ? "warning" : "danger"}
        accessibilityLabel={`remote-link-${state()}`}
        title={state() === "reconnecting" ? undefined : headline()}
        message={state() === "reconnecting" ? headline() : state() === "host-outdated"
          ? tr("ssh.link.hostOutdatedHint") : detail() ? localizeHostError(detail(), "ssh") : tr("ssh.link.offlineHint")}
        action={<If when={state() !== "reconnecting" && state() !== "host-outdated"}>
          <Button label={state() === "auth-required" ? tr("ssh.link.signIn") : tr("ssh.link.reconnect")}
            accessibilityLabel="remote-link-reconnect" variant="secondary" size={compactLayout() ? "sm" : "xs"}
            leadingIcon={state() === "auth-required" ? "key" : "refresh"}
            onPress={() => void retryRemoteWorkspace(workspace())} />
        </If>} />
    </If>
  );
}

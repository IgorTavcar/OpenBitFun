import { cleanup, signal, View } from "nsh";
import { readyAcpChoiceForEcosystem, type AgentChoice } from "../agentModeStore";
import { forkSession, type ExternalTranscriptHistory } from "../api";
import { backendConnection, fleetActive, invokeCommand } from "../bridge";
import { EXTERNAL_SESSION_NAMES, notifyExternalSessionPreferencesChanged } from "../externalSessionHistory";
import { tr } from "../i18n";
import { activeSessionDevice, deviceContext } from "../state";
import { space } from "../theme";
import { Button, InlineBanner } from "./primitives";

export function ExternalHistoryBanner(props: {
  history: ExternalTranscriptHistory;
  sessionKey: string | null;
  sessionId: string | null;
  deviceId: string;
  workspaceId: string | null;
  creating: boolean;
  onOpen: (sessionId: string, deviceId: string, workspaceId: string) => void;
}) {
  const busy = signal<string | null>(null);
  const feedback = signal<{ key: string; message: string; removed?: boolean } | null>(null);
  let ticket = 0;
  cleanup(() => { ticket += 1; });
  const currentFeedback = () => feedback()?.key === props.sessionKey ? feedback() : null;
  const name = () => EXTERNAL_SESSION_NAMES[props.history.ecosystemId] ?? props.history.ecosystemId;
  const acpContinuation = (): AgentChoice | null => {
    if (props.history.kind !== "source" || !props.history.viewedTurnId) return null;
    if (fleetActive() && props.deviceId && props.deviceId !== (activeSessionDevice() || deviceContext())) {
      return null;
    }
    return readyAcpChoiceForEcosystem(props.history.ecosystemId);
  };
  const message = () => {
    const history = props.history;
    const feedbackMessage = currentFeedback()?.message;
    if (feedbackMessage) return feedbackMessage;
    if (history.kind === "branch") return tr("sessions.externalHistoryBranch", { name: name() });
    if (props.creating) return tr("sessions.externalHistoryCreating");
    if (history.sourceStatus === "unsupported") return tr("sessions.externalHistoryUpdateHost");
    if (history.sourceStatus === "unavailable") return tr(history.viewedTurnId
      ? "sessions.externalHistoryCached" : "sessions.externalHistoryUnavailable", { name: name() });
    if (!history.viewedTurnId) return tr("sessions.externalHistoryNoTurns", { name: name() });
    return tr(history.incomplete ? "sessions.externalHistoryIncomplete" : "sessions.externalHistorySource", { name: name() });
  };

  async function continueWithAcp(choice: AgentChoice): Promise<void> {
    const { history, workspaceId, deviceId, sessionKey, sessionId } = props;
    if (history.kind !== "source" || !sessionId || !history.viewedTurnId) return;
    if (!workspaceId || !sessionKey || busy() === sessionKey || props.creating) return;
    const connection = backendConnection();
    const version = ++ticket;
    const current = () => ticket === version && props.sessionKey === sessionKey && backendConnection() === connection;
    const route = fleetActive() && deviceId ? { target: deviceId } : undefined;
    busy.set(sessionKey);
    try {
      const branch = await forkSession(sessionId, history.viewedTurnId, workspaceId, route, {
        targetAgentType: choice.id,
      });
      if (current()) props.onOpen(branch.sessionId, deviceId, workspaceId);
    } catch (error) {
      if (current()) {
        feedback.set({ key: sessionKey, message: String(error instanceof Error ? error.message : error) });
      }
    } finally {
      if (ticket === version) busy.set(null);
    }
  }

  async function act(): Promise<void> {
    const { history, workspaceId, deviceId, sessionKey, sessionId } = props;
    if (!workspaceId || !sessionKey || busy() === sessionKey || props.creating) return;
    const connection = backendConnection();
    const version = ++ticket;
    const current = () => ticket === version && props.sessionKey === sessionKey && backendConnection() === connection;
    const route = fleetActive() && deviceId ? { target: deviceId } : undefined;
    const restore = currentFeedback()?.removed === true;
    busy.set(sessionKey);
    try {
      if (history.kind === "source") {
        if (!sessionId || !history.viewedTurnId) return;
        const branch = await forkSession(sessionId, history.viewedTurnId, workspaceId, route);
        if (current()) props.onOpen(branch.sessionId, deviceId, workspaceId);
        return;
      }
      const sourceId = history.sourceSessionId;
      if (restore) {
        await invokeCommand("restore_removed_external_session", {
          ecosystemId: history.ecosystemId, sessionId: sourceId, targetWorkspaceId: workspaceId,
        }, route);
        notifyExternalSessionPreferencesChanged(deviceId);
      }
      if (!current()) return;
      const source = await invokeCommand<unknown>("load_persisted_session_metadata", {
        session_id: sourceId, workspace_id: workspaceId,
      }, route);
      if (!current()) return;
      if (source) {
        feedback.set(null);
        props.onOpen(sourceId, deviceId, workspaceId);
        return;
      }
      const removed = await invokeCommand<Array<{ sessionId: string; workspaceId: string }>>(
        "list_removed_external_sessions", { ecosystemId: history.ecosystemId }, route,
      );
      if (!current()) return;
      const canRestore = removed.some(row => row.sessionId === sourceId && row.workspaceId === workspaceId);
      feedback.set({ key: sessionKey, removed: canRestore,
        message: tr(canRestore ? "sessions.externalHistoryRemoved" : "sessions.externalHistoryMissing") });
    } catch (error) {
      if (current()) feedback.set({ key: sessionKey, removed: restore,
        message: history.kind === "branch" ? tr("sessions.externalHistoryOpenFailed") : String(error instanceof Error ? error.message : error) });
    } finally {
      if (ticket === version) busy.set(null);
    }
  }

  return <InlineBanner
    tone={props.history.kind === "source" && props.history.sourceStatus === "unavailable" ? "warning" : "info"}
    icon={props.history.kind === "source" ? "link" : "git-branch"}
    message={message()}
    action={<If when={props.history.kind === "branch" || Boolean(props.history.viewedTurnId)}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
        <If when={acpContinuation()}>
          {choice => (
            <Button size="xs" variant="secondary"
              accessibilityLabel="external-history-continue-acp"
              disabled={!props.workspaceId || props.creating || Boolean(props.sessionKey && busy() === props.sessionKey)}
              label={tr("sessions.externalHistoryContinueAcp", { name: name() })}
              onPress={() => void continueWithAcp(choice())} />
          )}
        </If>
        <Button size="xs" variant="ghost"
          accessibilityLabel={props.history.kind === "branch" ? "external-history-open-source" : "external-history-fork"}
          disabled={!props.workspaceId || props.creating || Boolean(props.sessionKey && busy() === props.sessionKey)}
          label={tr(props.history.kind === "source" ? "sessions.fork" :
            currentFeedback()?.removed ? "sessions.externalHistoryRestore" : "sessions.externalHistoryOpen")}
          onPress={() => void act()} />
      </View>
    </If>}
  />;
}

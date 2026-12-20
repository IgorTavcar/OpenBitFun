import { loadPersistedSessionMetadata, type SessionSummary } from "./api";
import { backendConnection, invokeCommand } from "./bridge";
import type { ToolCallView } from "./format";
import { localizeHostError, tr } from "./i18n";
import { selectSecondarySession } from "./splitSessionStore";
import {
  activeScene, activeSessionKey, deviceIdOfKey, rememberSubagentSession, rememberWorkspaceSessionSummaries,
  secondarySessionKey, selectSession, sessionIdOfKey, sessionKey,
} from "./state";
import { compactLayout } from "./theme";
import { normalizeToolName, toolInputRecord } from "./toolPresentation";
import { pushToast } from "./ui/overlays";

interface ChildSession extends Pick<SessionSummary, "sessionId" | "agentType" | "sessionName"> {
  parentSessionId?: string;
  parentToolCallId?: string;
  agentId?: string;
}

let latestOpen = 0;

export async function openToolSubagent(
  call: ToolCallView, pane: 0 | 1, origin: string | null, workspaceId?: string | null,
): Promise<void> {
  const request = ++latestOpen;
  const selected = pane === 1 ? secondarySessionKey : activeSessionKey;
  const parentKey = origin ?? selected();
  if (!parentKey || selected() !== parentKey || !workspaceId) return;
  const parentId = sessionIdOfKey(parentKey);
  const device = deviceIdOfKey(parentKey);

  const connection = backendConnection();
  const previousSecondary = secondarySessionKey();
  const stillCurrent = () => request === latestOpen && activeScene() === "sessions"
    && backendConnection() === connection && selected() === parentKey && previousSecondary === secondarySessionKey();

  let childId = call.subagentSessionId;
  let header: ChildSession | null | undefined;
  try {
    // Live rows and older transcripts can predate the stamped child-session link.
    if (!childId) {
      const lineage = await invokeCommand<{ sessions: ChildSession[] } | null>("get_session_lineage",
        { session_id: parentId, workspace_id: workspaceId }, { target: device });
      if (!stillCurrent()) return;
      const resultAgent = toolInputRecord(call.result).agent_id;
      const isFollowup = normalizeToolName(call.name) === "agentsendinput";
      const agentId = resultAgent ?? (isFollowup ? toolInputRecord(call.input).agent_id : undefined);
      const children = lineage?.sessions.filter(row => row.parentSessionId === parentId);
      header = children?.find(row => !!call.id && row.parentToolCallId === call.id)
        ?? children?.find(row => typeof agentId === "string" && row.agentId === agentId);
      if (!header) {
        pushToast(tr("chat.tool.subagentUnavailable"), "warning");
        return;
      }
      childId = header.sessionId;
    }
    // Internal sessions can be absent from the workspace catalogue. Seed the
    // composer from the child on its owner before it can submit a continuation.
    if (!header?.agentType) {
      header = await loadPersistedSessionMetadata(childId, workspaceId, { target: device });
      if (!stillCurrent()) return;
    }
    if (header?.agentType && header.sessionId === childId) {
      rememberWorkspaceSessionSummaries(device, [{
        sessionId: childId, sessionName: header.sessionName, agentType: header.agentType, workspaceId,
      }], connection);
    }
  } catch (error) {
    if (!stillCurrent()) return;
    pushToast(localizeHostError(error), "error");
    if (!childId) return;
  }
  // Tool links and lineage also identify children on hosts predating the transcript flag.
  rememberSubagentSession(sessionKey(childId, device));
  if (compactLayout()) selectSession(childId, device, workspaceId);
  else selectSecondarySession(childId, device, workspaceId);
}

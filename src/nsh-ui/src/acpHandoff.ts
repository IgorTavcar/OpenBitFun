import { getAcpSessionOptions, type AcpHandoffExcerpt } from "./api";
import { backendConnection, fleetActive } from "./bridge";
import type { ComposerDraftTarget } from "./composerDraftStore";
import { tr } from "./i18n";

/** A pending choice belongs to the same controller, device and session as the text draft. */
export interface AcpHandoffDraft {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  fromClientId: string;
  toClientId: string;
  fromLabel: string;
  toLabel: string;
  status: "loading" | "ready" | "failed";
  error?: string;
  excerpts: AcpHandoffExcerpt[];
  revision?: string;
  selected: string[];
}

export function handoffBlockReason(
  draft: AcpHandoffDraft, sessionId: string, deviceId: string, workspaceId: string | undefined,
  owner: string, busy: boolean,
): string {
  if (busy) return tr("sessions.handoffBusy");
  if (draft.sessionId !== sessionId || draft.deviceId !== deviceId || draft.workspaceId !== workspaceId
      || owner !== "acp:" + draft.fromClientId) return tr("sessions.handoffStale");
  if (draft.status === "loading") return tr("sessions.handoffLoading");
  if (draft.status === "failed") return draft.error || tr("sessions.handoffFailed");
  return "";
}

/** A controller can reconnect to an older host after the preview. Never pass
 * the new client to a mutating operation until the host confirms support. */
export async function requireHandoffHost(draft: AcpHandoffDraft, target: ComposerDraftTarget): Promise<void> {
  const { fromClientId, sessionId, deviceId, workspaceId } = draft;
  if (backendConnection() !== target.connection || target.read().acpHandoff !== draft) {
    throw new Error(tr("sessions.handoffStale"));
  }
  const options = await getAcpSessionOptions(
    { sessionId, clientId: fromClientId, workspaceId, observeOnly: true },
    fleetActive() && deviceId ? { target: deviceId } : undefined,
  );
  if (backendConnection() !== target.connection || target.read().acpHandoff !== draft) {
    throw new Error(tr("sessions.handoffStale"));
  }
  if (options.supportsAgentHandoff !== true) throw new Error(tr("sessions.handoffUnsupported"));
}

/** The host checks the revision and quotes its own text. */
export async function handoffMetadata(
  draft: AcpHandoffDraft, text: string, target: ComposerDraftTarget,
  metadata: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> {
  await requireHandoffHost(draft, target);
  const { fromClientId, toClientId } = draft;
  const turnIds = text.trimStart().startsWith("/") ? [] : draft.selected;
  return {
    ...metadata,
    acpHandoff: { fromClientId, toClientId, turnIds, ...(turnIds.length ? { revision: draft.revision } : {}) },
  };
}

export function clearAcceptedHandoff(target: ComposerDraftTarget, handoff: AcpHandoffDraft): void {
  target.update(draft => draft.acpHandoff === handoff ? { ...draft, acpHandoff: undefined } : draft);
}

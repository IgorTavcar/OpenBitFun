// The Rust transfer worker owns the data, progress and retry cursor. The view
// holds only a picker interaction and a subscription to the current session.
import { signal } from "nsh";
import type { BackendConnection } from "./backendConnection";
import { backendConnection, invokeDesktopPaste, pickLocalDirectory, pickLocalFiles } from "./bridge";
import type { ControllerDesktopFiles, DesktopFileStatus } from "./controller/controllerPort";
import { tr } from "./i18n";

type Endpoint = { viewerId: string } | { tunnelId: number; sessionId: string; files: ControllerDesktopFiles };
type Selection = "file" | "folder" | "photo" | "receive";
type Control = "pause" | "resume" | "cancel" | "status";
interface Interaction {
  endpoint: Endpoint;
  connection: BackendConnection | null;
  kind: Selection;
  selection: string;
  receiving: boolean;
  staged?: string;
  cancelRequested?: boolean;
  destination?: string;
  revision: number;
}

export const desktopFileEndpoint = signal<Endpoint | null>(null);
export const desktopFileStatus = signal<DesktopFileStatus | null>(null);
export const desktopFilePicking = signal(false);
export const desktopFileReceiving = signal(false);

let current: Interaction | null = null;
let owner: BackendConnection | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

export function desktopFileBusy(): boolean {
  const phase = desktopFileStatus()?.phase;
  return desktopFilePicking() || phase === "preparing" || phase === "transferring" || phase === "paused";
}

function clearTimer(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

function discard(job: Interaction): void {
  if ("files" in job.endpoint && job.staged) {
    void job.endpoint.files.discard(job.selection, job.staged).catch(() => undefined);
    job.staged = undefined;
  }
}

export function bindDesktopFiles(endpoint: Endpoint | null, connection?: BackendConnection): void {
  clearTimer();
  if (current) discard(current);
  current = null;
  desktopFileStatus.set(null);
  desktopFilePicking.set(false);
  desktopFileReceiving.set(false);
  if (endpoint !== desktopFileEndpoint()) {
    owner = endpoint && "viewerId" in endpoint ? connection ?? backendConnection() : null;
  }
  desktopFileEndpoint.set(endpoint);
}

export function dismissDesktopTransfer(): void {
  if (!desktopFileBusy()) bindDesktopFiles(desktopFileEndpoint());
}

export async function retryDesktopTransfer(): Promise<void> {
  if (current && current.endpoint === desktopFileEndpoint() && desktopFileStatus()?.phase === "failed") {
    // Sending requires a fresh picker confirmation. No path from the failed
    // selection is retained or reused after a disconnect.
    await startDesktopTransfer(current.kind);
  }
}

export async function revealDesktopTransfer(): Promise<boolean> {
  const job = current;
  if (!job?.destination || !job.connection || desktopFileStatus()?.phase !== "completed") return false;
  try {
    await invokeDesktopPaste(job.connection, "reveal_in_explorer", { path: job.destination });
    return true;
  } catch {
    return false;
  }
}

function desktopIntent(job: Interaction, operation: Record<string, unknown>): Promise<DesktopFileStatus> {
  if (job.connection !== backendConnection() || !("viewerId" in job.endpoint)) throw new Error("transfer_unavailable");
  return invokeDesktopPaste(job.connection, "remote_desktop_local_transfer", {
    viewerId: job.endpoint.viewerId, operation,
  });
}

function failed(job: Interaction, error: unknown): void {
  if (job !== current) return;
  discard(job);
  desktopFilePicking.set(false);
  desktopFileStatus.set({
    phase: "failed", name: "", transferredBytes: 0, totalBytes: 0, notice: String(error),
  });
}

// Only the local picker and share sheet run here. A permission_denied from
// the transfer itself must still describe the remote session's permissions.
async function phoneDialog<T>(kind: "pick" | "share", open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (error) {
    if (!/\bpermission_denied\b/.test(String(error))) throw error;
    throw new Error(kind === "pick" ? "transfer_picker_failed" : "transfer_share_unavailable");
  }
}

async function show(job: Interaction, status: DesktopFileStatus): Promise<void> {
  const received = job.receiving && status.phase === "completed";
  if (current !== job) {
    if (received) {
      job.staged = status.name;
      discard(job);
    }
    return;
  }
  if (received && "viewerId" in job.endpoint && status.destinationPath) {
    job.destination = status.destinationPath;
  } else if (status.destinationPath) {
    // Neither a mobile share nor an upload can reveal a local desktop path.
    status = { ...status, destinationPath: undefined };
  }
  desktopFilePicking.set(false);
  const previous = desktopFileStatus();
  if (previous?.phase !== status.phase || previous.name !== status.name
    || previous.transferredBytes !== status.transferredBytes || previous.totalBytes !== status.totalBytes
    || previous.notice !== status.notice || previous.destinationPath !== status.destinationPath) desktopFileStatus.set(status);
  if (desktopFileBusy()) {
    timer = setTimeout(() => void controlDesktopTransfer("status"), 250);
    return;
  }
  discard(job);
  if (received && "files" in job.endpoint) {
    desktopFilePicking.set(true);
    let shared = false;
    try {
      // A native transfer may have finished while Cancel was in flight.
      // Keep the private copy unshared even if the terminal receipt won.
      if (!job.cancelRequested) {
        const files = job.endpoint.files;
        shared = await phoneDialog("share", () => files.share(
          job.selection, status.name, tr("remoteDesktop.files.receive"), () => current === job,
        ));
      }
    } finally {
      // A successful recipient may still read the file after the sheet closes.
      // A failed or dismissed share can be removed even after switching devices.
      if (!shared) {
        job.staged = status.name;
        discard(job);
      }
      if (job === current) desktopFilePicking.set(false);
    }
    if (job === current && !shared) desktopFileStatus.set({ ...status, phase: "cancelled" });
  }
}

export async function controlDesktopTransfer(action: Control): Promise<void> {
  const job = current;
  if (!job || !desktopFileBusy() || desktopFilePicking()) return;
  clearTimer();
  if (action === "cancel") job.cancelRequested = true;
  const revision = ++job.revision;
  const target = job.endpoint;
  try {
    const status = "viewerId" in target
      ? await desktopIntent(job, { action })
      : await target.files.dispatch(target.tunnelId, target.sessionId, job.selection, { action });
    if (revision === job.revision || current !== job) await show(job, status);
  } catch (error) {
    if (revision === job.revision) failed(job, error);
  }
}

export async function startDesktopTransfer(kind: Selection): Promise<void> {
  const endpoint = desktopFileEndpoint();
  if (!endpoint || desktopFileBusy()) return;
  const job: Interaction = {
    endpoint, connection: owner, kind, selection: "files" in endpoint ? crypto.randomUUID() : "",
    receiving: kind === "receive", revision: 0,
  };
  current = job;
  desktopFileStatus.set(null);
  desktopFilePicking.set(true);
  desktopFileReceiving.set(kind === "receive");
  try {
    if ("viewerId" in endpoint) {
      if (job.connection !== backendConnection()) throw new Error("transfer_unavailable");
      const paths = kind === "folder"
        ? [await pickLocalDirectory({ title: tr("remoteDesktop.files.folder") })].filter((p): p is string => !!p)
        : kind === "file" ? await pickLocalFiles(tr("remoteDesktop.files.send")) : [];
      if (job !== current || (kind !== "receive" && !paths.length)) return;
      const operation = kind === "receive" ? { action: "receive" } : { action: "send", paths };
      await show(job, await desktopIntent(job, operation));
    } else if (kind !== "folder") {
      if (kind !== "receive") {
        const name = await phoneDialog("pick", () => endpoint.files.pick(job.selection, kind, () => current === job));
        if (!name) return;
        job.staged = name;
        if (job !== current) { discard(job); return; }
      }
      await show(job, await endpoint.files.dispatch(endpoint.tunnelId, endpoint.sessionId, job.selection,
        job.staged ? { action: "send", name: job.staged } : { action: "receive" }));
    }
  } catch (error) {
    failed(job, error);
  } finally {
    if (job === current) desktopFilePicking.set(false);
  }
}

export function desktopTransferLabel(status: DesktopFileStatus): string {
  if ((status.phase === "preparing" || status.phase === "transferring")
    && status.notice === "waiting_for_viewer") return tr("shell.backend.reconnecting");
  switch (status.phase) {
    case "completed":
      if (desktopFilePicking()) return tr("remoteDesktop.files.sharing");
      return tr(!desktopFileReceiving() ? "remoteDesktop.files.sent"
        : desktopFileEndpoint() && "files" in desktopFileEndpoint()! ? "remoteDesktop.files.shared" : "remoteDesktop.files.saved",
        { name: status.name });
    case "paused": return tr("remoteDesktop.files.paused", { name: status.name });
    case "cancelled": return tr("remoteDesktop.files.cancelled");
    case "failed": {
      const error = status.notice ?? "";
      if (error.includes("transfer_copy_first")) return tr("remoteDesktop.files.copyFirst");
      if (error.includes("storage_full")) return tr("remoteDesktop.files.space");
      if (error.includes("transfer_picker_limit")) return tr("remoteDesktop.files.limit");
      if (/transfer_picker_(failed|unavailable)/.test(error)) return tr("remoteDesktop.files.pickerFailed");
      if (error.includes("transfer_locked")) return tr("remoteDesktop.files.locked");
      if (error.includes("transfer_expired")) return tr("remoteDesktop.files.expired");
      if (error.includes("transfer_share_unavailable")) return tr("remoteDesktop.files.shareFailed");
      if (error.includes("transfer_publish_unconfirmed")) return tr("remoteDesktop.files.unconfirmed");
      if (error.includes("transfer_busy")) return tr("remoteDesktop.files.busy");
      if (/session_closed|unknown_session|transfer_unknown|transfer_unavailable/.test(error)) return tr("remoteDesktop.files.reconnect");
      if (/permission_denied|view_only|remote_control_disabled|forbidden_for_scope/.test(error)) return tr("remoteDesktop.files.denied");
      if (/checksum_mismatch|file_changed|selection_changed/.test(error)) return tr("remoteDesktop.files.changed");
      if (/invalid_(file_)?name|unsupported_file_type/.test(error)) return tr("remoteDesktop.files.invalid");
      return tr("remoteDesktop.files.failed");
    }
    case "preparing": return tr("remoteDesktop.files.preparing");
    case "transferring": {
      const endpoint = desktopFileEndpoint();
      return tr(!desktopFileReceiving() ? "remoteDesktop.files.sending"
        : endpoint && "files" in endpoint ? "remoteDesktop.files.phoneReceiving" : "remoteDesktop.files.receiving",
        { name: status.name });
    }
  }
}

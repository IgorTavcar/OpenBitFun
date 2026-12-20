// The browser/phone listener of this backend (OBP over WebSocket): status,
// the owner's loopback link and paired-client revocation. Phones pair over the
// account's device mesh (`phoneStore.ts`, `obp_create_pairing {via: "mesh"}`);
// the LAN listener was retired, since devices on one network already reach
// each other directly through the mesh. Every command here is
// `ControllerLocal`: a paired phone or browser is refused by the backend, so
// this surface shows the refusal instead of a card.

import { openUrl, signal } from "nsh";
import { invokeCommand } from "./bridge";
import { errorMessageOf } from "./backendConnection";
import { localizeHostError, tr } from "./i18n";

export interface ObpPairedClient {
  id: string;
  name: string;
  createdAtMs: number;
  lastSeenAtMs: number | null;
  connected: boolean;
}

export interface ObpStatus {
  available: boolean;
  unavailableReason?: string;
  protocol: number;
  webUi: boolean;
  loopbackUrl: string | null;
  ownerUrl: string | null;
  lanUrl?: string | null;
  lanOwnerUrl?: string | null;
  pairedClients: ObpPairedClient[];
  ownerConnections: number;
  pairedConnections: number;
  accountDeviceConnections?: number;
  /** The mesh listener's port; absent on an older backend. */
  meshPort?: number | null;
}

export interface ObpPairingOffer {
  qrPayload: string;
  url: string;
  fingerprint: string;
  expiresAtMs: number;
}

export const obpStatus = signal<ObpStatus | null>(null);
/** Why the status could not be read (an older host, a paired client's scope). */
export const obpError = signal("");
export const obpBusy = signal(false);

/** An older backend has no listener commands at all. */
function describe(error: unknown): string {
  const message = errorMessageOf(error);
  if (message.startsWith("unsupported_in_native_host: obp_") || /unknown|not found|not allowed/i.test(message)) {
    return "obp_update_host";
  }
  if (message.startsWith("forbidden_for_scope:") || message.includes("is local-only")) return "obp_owner_only";
  return message;
}

export async function loadObpStatus(): Promise<void> {
  try {
    obpStatus.set(await invokeCommand<ObpStatus>("obp_get_status"));
    obpError.set("");
  } catch (error) {
    obpStatus.set(null);
    obpError.set(describe(error));
  }
}

async function run(action: () => Promise<void>): Promise<void> {
  if (obpBusy()) return;
  obpBusy.set(true);
  try {
    await action();
    obpError.set("");
  } catch (error) {
    obpError.set(describe(error));
  } finally {
    obpBusy.set(false);
  }
}

export function revokeObpClient(clientId: string): Promise<void> {
  return run(async () => {
    obpStatus.set(await invokeCommand<ObpStatus>("obp_revoke_paired_client", { clientId }));
  });
}

export function obpErrorMessage(code: string): string {
  if (code === "obp_update_host") return tr("devices.obp.updateHost");
  if (code === "obp_owner_only") return tr("devices.obp.ownerOnly");
  if (code === "obp_no_web_ui") return tr("devices.obp.noWebUi");
  if (code === "obp_no_loopback") return tr("devices.obp.noLoopback");
  if (code.startsWith("obp_unavailable")) return tr("devices.obp.unavailable");
  return localizeHostError(code);
}

export function preferredWebUiUrl(status: ObpStatus | null): string | null {
  if (!status) return null;
  return status.lanOwnerUrl || status.ownerUrl || null;
}

export function openOwnerBrowser(explicitUrl?: string): Promise<boolean> {
  let opened = false;
  return run(async () => {
    if (explicitUrl) {
      await openUrl(explicitUrl);
      opened = true;
      return;
    }
    let status = obpStatus();
    if (!status || !status.ownerUrl || !status.webUi) {
      status = await invokeCommand<ObpStatus>("obp_get_status");
      obpStatus.set(status);
    }
    if (!status.available) {
      throw new Error(status.unavailableReason || "obp_unavailable");
    }
    if (!status.webUi) {
      throw new Error("obp_no_web_ui");
    }
    const targetUrl = status.ownerUrl;
    if (!targetUrl) {
      throw new Error("obp_no_loopback");
    }
    await openUrl(targetUrl);
    opened = true;
  }).then(() => opened);
}

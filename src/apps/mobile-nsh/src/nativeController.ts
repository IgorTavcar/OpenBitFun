// The controller port of the NSH phone app, over its native module
// (`openbitfun/mobile`, `src/apps/mobile-nsh/native`): GitHub and email sign-in
// through the account APIs every OpenBitFun device uses, the device key in the
// platform keystore, OpenBitFun Link joined as a controller node, and OBP to a
// device over a Link stream with the account-device handshake.
//
// Display-only: every fact (account, devices, routes, why a device cannot be
// reached) comes from the module; this file only adapts its JSON strings to the
// port's types. A device connection is the generic JSON wire the desktop's
// in-process backend also speaks, so the UI cannot tell the two apart.

import { Share } from "nsh-extra";
import { Controller } from "openbitfun/mobile";
import { readAccountIdentity } from "../../../nsh-ui/src/accountIdentity";
import { errorMessageOf } from "../../../nsh-ui/src/backendConnection";
import { installBackendConnection, installWindowShell } from "../../../nsh-ui/src/bridge";
import { createIdleConnection } from "../../../nsh-ui/src/controller/controllerStore";
import { createJsonWireConnection } from "../../../nsh-ui/src/jsonWireConnection";
import { createMobileShell, discardDesktopSelection, pickDesktopSelection, shareDesktopSelection } from "./mobileShell";
import {
  ControllerError,
  installControllerPort,
  readGitHubChallenge,
  readGitHubPoll,
  type ControllerAccount,
  type ControllerCodeChallenge,
  type ControllerConnectOptions,
  type ControllerConnection,
  type ControllerDevice,
  type ControllerErrorCode,
  type ControllerPort,
  type ControllerDesktopFiles,
  type DesktopFileStatus,
} from "../../../nsh-ui/src/controller/controllerPort";

const PORT_CODES: readonly ControllerErrorCode[] = [
  "invalid_email",
  "invalid_code",
  "rate_limited",
  "signed_out",
  "unreachable",
  "unsupported",
  "unavailable",
  "network",
];

/** The module rejects port calls with `<code>: <sentence>`. */
export function nativePortError(reason: unknown): ControllerError {
  const text = errorMessageOf(reason);
  const split = text.indexOf(": ");
  const prefix = split > 0 ? text.slice(0, split) : "";
  if ((PORT_CODES as readonly string[]).includes(prefix)) {
    return new ControllerError(prefix as ControllerErrorCode, text.slice(split + 2));
  }
  return new ControllerError("unavailable", text);
}

async function portCall<T>(call: () => Promise<string>, read: (value: unknown) => T): Promise<T> {
  let text: string;
  try {
    text = await call();
  } catch (reason) {
    throw nativePortError(reason);
  }
  return read(text === "" ? null : JSON.parse(text));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readAccount(value: unknown): ControllerAccount | null {
  const item = record(value);
  const accountId = text(item.accountId);
  const deviceId = text(item.deviceId);
  if (!accountId || !deviceId) return null;
  return { accountId, identity: readAccountIdentity(item.identity), deviceId };
}

function readChallenge(value: unknown): ControllerCodeChallenge {
  const item = record(value);
  return {
    challengeId: text(item.challengeId) ?? "",
    email: text(item.email) ?? "",
    codeLength: count(item.codeLength) ?? 8,
    retryAfterSeconds: count(item.retryAfterSeconds) ?? 0,
    expiresAt: count(item.expiresAt),
  };
}

export function readDevices(value: unknown): ControllerDevice[] {
  if (!Array.isArray(value)) return [];
  const out: ControllerDevice[] = [];
  for (const raw of value) {
    const item = record(raw);
    const deviceId = text(item.deviceId);
    if (!deviceId) continue;
    const unavailable = record(item.unavailable);
    out.push({
      deviceId,
      name: text(item.name) ?? deviceId,
      kind: text(item.kind),
      os: text(item.os),
      model: text(item.model),
      clientVersion: text(item.clientVersion),
      online: item.online === true,
      lastSeenAt: count(item.lastSeenAt),
      connectable: item.connectable === true,
      unavailable: text(unavailable.code)
        ? { code: text(unavailable.code)!, message: text(unavailable.message) ?? "" }
        : null,
      route: text(item.route),
    });
  }
  return out;
}

/** The module's entry ranking, present on modules with the fleet layer. */
interface NativeEntryRanking {
  entryCandidates(): Promise<string>;
}

interface NativeOpeningDevices {
  openingDevices(): Promise<string>;
}

export function readOpeningDevices(value: unknown): { devices: ControllerDevice[]; entryCandidates: string[] } {
  const snapshot = record(value);
  if (!Array.isArray(snapshot.devices) || !Array.isArray(snapshot.entryCandidates)) {
    throw new ControllerError("unavailable", "The native controller returned an invalid device list.");
  }
  return { devices: readDevices(snapshot.devices), entryCandidates: readEntryCandidates(snapshot) };
}

/** The module's loopback TCP tunnel for Remote Desktop streaming over OpenBitFun Link. */
interface NativeTcpTunnel {
  openTcpTunnel(targetDeviceId: string, remotePort: number, fileSessionId?: string): Promise<string>;
  closeTcpTunnel(tunnelId: number): Promise<void>;
  transferDesktopFile(tunnelId: number, operationJson: string): Promise<string>;
  pickDesktopFile?(selection: string): Promise<string | null>;
  stageDesktopSelection(selection: string, name: string, totalBytes: number, offset: number, bytes: Uint8Array | null): Promise<void>;
}

export function readTcpTunnel(value: unknown): { tunnelId: number; localPort: number } {
  const item = record(value);
  const tunnelId = count(item.tunnelId);
  const localPort = count(item.localPort);
  if (tunnelId === null || localPort === null || localPort <= 0) {
    throw new ControllerError("unavailable", "The native controller returned an invalid Remote Desktop tunnel.");
  }
  return { tunnelId, localPort };
}

/** The module answers the ranked device ids, best first. */
export function readEntryCandidates(value: unknown): string[] {
  const list = Array.isArray(value) ? value : Array.isArray(record(value).entryCandidates) ? (record(value).entryCandidates as unknown[]) : [];
  return list.filter((item): item is string => typeof item === "string" && item.length > 0);
}

async function connect(deviceId: string, options?: ControllerConnectOptions): Promise<ControllerConnection> {
  let handle: number;
  if (options?.signal?.aborted) throw new ControllerError("unreachable", "The connection attempt was cancelled");
  try {
    // The fleet entry walker passes its vector cursor; the module sends it in the hello.
    handle = await Controller.connect(deviceId, options?.fleet ? JSON.stringify({ fleet: options.fleet }) : null);
  } catch (reason) {
    throw nativePortError(reason);
  }
  if (options?.signal?.aborted) {
    void Controller.disconnect(handle).catch(() => undefined);
    throw new ControllerError("unreachable", "The connection attempt was cancelled");
  }
  let closed = false;
  const wire = createJsonWireConnection(
    {
      invoke: (command, argsJson) =>
        closed ? Promise.reject(new Error("the device connection was closed")) : Controller.invoke(handle, command, argsJson),
      nextEvents: afterSeq =>
        closed
          ? Promise.resolve("[]")
          : afterSeq === undefined
            ? Controller.nextEvents(handle, null)
            : Controller.nextEvents(handle, afterSeq),
      ready: () => Controller.hello(handle),
      reconnect: () => Controller.hello(handle),
    },
    { kind: "mesh", fleetCursor: options?.fleet?.cursor },
  );
  try {
    // Resolve hello before returning so `opened.fleet()` is populated for `withFleetFailover`.
    await wire.ready();
  } catch (reason) {
    closed = true;
    wire.close();
    void Controller.disconnect(handle).catch(() => undefined);
    throw nativePortError(reason);
  }
  return {
    ...wire,
    kind: wire.kind,
    deviceId,
    close() {
      if (closed) return;
      closed = true;
      wire.close();
      void Controller.disconnect(handle).catch(() => undefined);
    },
  };
}

const desktopFiles: ControllerDesktopFiles = {
  pick: (id, kind, isCurrent) => {
    const native = Controller as unknown as NativeTcpTunnel;
    return pickDesktopSelection(id, kind,
      (selection, name, total, offset, bytes) => native.stageDesktopSelection(selection, name, total, offset, bytes),
      isCurrent, native.pickDesktopFile?.bind(native));
  },
  discard: discardDesktopSelection,
  share: (id, name, title, isCurrent) => shareDesktopSelection(Share, id, name, title, isCurrent),
  dispatch: (tunnelId, sessionId, selectionId, intent) => portCall(
    () => (Controller as unknown as NativeTcpTunnel).transferDesktopFile(
      tunnelId, JSON.stringify({ sessionId, selectionId, ...intent }),
    ),
    value => value as DesktopFileStatus,
  ),
};

/** The phone app's controller port. */
export const nativeController: ControllerPort = {
  kind: "native",
  restore: () => portCall(() => Controller.restore(), readAccount),
  github: typeof Controller.startGithub === "function" && typeof Controller.pollGithub === "function" ? {
    start: () => portCall(() => Controller.startGithub(), readGitHubChallenge),
    poll: id => portCall(() => Controller.pollGithub(id), value => readGitHubPoll(value, readAccount)),
  } : undefined,
  requestCode: (email, options) => portCall(() => Controller.requestCode(email, options?.locale ?? null), readChallenge),
  verifyCode: (challenge, code) =>
    portCall(
      () => Controller.verifyCode(challenge.challengeId, code),
      value => {
        const account = readAccount(value);
        if (!account) throw new ControllerError("unavailable", "The sign-in finished without an account.");
        return account;
      },
    ),
  async signOut() {
    try {
      await Controller.signOut();
    } catch (reason) {
      throw nativePortError(reason);
    }
  },
  listDevices: () => portCall(() => Controller.listDevices(), readDevices),
  ...(typeof (Controller as { openingDevices?: unknown }).openingDevices === "function"
    ? { openingDevices: () => portCall(() => (Controller as unknown as NativeOpeningDevices).openingDevices(), readOpeningDevices) }
    : {}),
  connect,
  // The module ranks the account's runtime hosts (`rank_entry_candidates`); an
  // older module has no ranking and the app connects to one device as before.
  ...(typeof (Controller as { entryCandidates?: unknown }).entryCandidates === "function"
    ? { entryCandidates: () => portCall(() => (Controller as unknown as NativeEntryRanking).entryCandidates(), readEntryCandidates) }
    : {}),
  ...(typeof (Controller as { openTcpTunnel?: unknown }).openTcpTunnel === "function"
    ? {
        remoteDesktopTunnel: {
          files: typeof (Controller as { transferDesktopFile?: unknown }).transferDesktopFile === "function" &&
            typeof (Controller as { stageDesktopSelection?: unknown }).stageDesktopSelection === "function"
            ? desktopFiles : undefined,
          open: (targetDeviceId: string, remotePort: number, fileSessionId?: string) =>
            portCall(
              () => fileSessionId
                ? (Controller as unknown as NativeTcpTunnel).openTcpTunnel(targetDeviceId, remotePort, fileSessionId)
                : (Controller as unknown as NativeTcpTunnel).openTcpTunnel(targetDeviceId, remotePort),
              readTcpTunnel,
            ),
          close: async (tunnelId: number) => {
            try {
              await (Controller as unknown as NativeTcpTunnel).closeTcpTunnel(tunnelId);
            } catch {
              // Ignore teardown errors when the tunnel or controller runtime already closed.
            }
          },
        },
      }
    : {}),
};

installWindowShell(createMobileShell({ share: Share }));
installBackendConnection(createIdleConnection());
installControllerPort(nativeController);

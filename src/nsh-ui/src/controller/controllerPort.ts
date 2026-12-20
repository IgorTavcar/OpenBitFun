// The controller port: what a client without a backend of its own (a browser on
// the OpenBitFun domain, the NSH phone app) needs to drive the account's devices.
//
// The port is a transport and identity adapter, never a product backend: the
// account, the device list and every reason a device cannot be reached come from
// the server (or the native Link module); the controller shell only draws them.
// Two implementations exist:
//
// - `web` (`webController.ts`): HTTPS to the domain's gateway API, the browser's
//   device key in the page's WebCrypto/IndexedDB, and an end-to-end encrypted OBP
//   channel through the gateway's WebSocket pipe.
// - `native` (the phone app): the same calls over its native module, Link
//   embedded, the device key in the platform keystore.
//
// Keep this file free of browser and platform types: both implementations and
// the shell compile against it.

import type { AccountIdentity } from "../accountIdentity";
import type { BackendConnection } from "../backendConnection";
import type { FleetHello } from "../fleetTypes";

/** Which implementation a port is. */
export type ControllerKind = "web" | "native";

/** The signed-in account, as the server reports it. */
export interface ControllerAccount {
  /** The account id (the identity authority's `accountId`). Never shown. */
  accountId: string;
  /** Who is signed in, as every surface shows it; `null` when the server named no one. */
  identity: AccountIdentity | null;
  /** This controller's own device id in the account's device directory. */
  deviceId: string;
}

export interface ControllerGitHubChallenge {
  transactionId: string;
  authorizationUrl: string;
  pollIntervalSeconds: number;
}

export type ControllerGitHubPoll = { status: "pending" | "expired" } | { status: "authorized"; account: ControllerAccount };

export interface ControllerGitHubSignIn {
  start(): Promise<ControllerGitHubChallenge>;
  poll(transactionId: string): Promise<ControllerGitHubPoll>;
}

/**
 * Validates a GitHub authorization URL before opening or copying it.
 *
 * Matches the backend `validate_github_authorization_url` contract:
 * strict printable ASCII (no whitespace, control, or box-drawing chars),
 * `https://github.com/login/oauth/authorize?<query>` (or `/login/device` when
 * legacy device flow is explicitly allowed), well-formed query pairs, and—when
 * `redirect_uri` is present—a complete `https://` or loopback `http://` URL
 * with a non-empty callback path (rejecting truncated host-only callbacks).
 */
export function isValidGitHubAuthUrl(
  raw: string,
  options?: { allowLegacyDeviceFlow?: boolean },
): boolean {
  if (typeof raw !== "string" || raw.length === 0 || !/^[\x21-\x7e]+$/.test(raw)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    return false;
  }
  if (options?.allowLegacyDeviceFlow && parsed.pathname === "/login/device") {
    return true;
  }
  if (parsed.pathname !== "/login/oauth/authorize" || parsed.search.length <= 1) {
    return false;
  }
  const pairs = parsed.search.slice(1).split("&");
  let sawRedirectUri = false;
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) return false;
    if (pair.slice(0, eq) === "redirect_uri") {
      sawRedirectUri = true;
    }
  }
  if (sawRedirectUri) {
    const redirectRaw = parsed.searchParams.get("redirect_uri") ?? "";
    if (!redirectRaw || !/^[\x21-\x7e]+$/.test(redirectRaw)) return false;
    let redirect: URL;
    try {
      redirect = new URL(redirectRaw);
    } catch {
      return false;
    }
    const isHttps = redirect.protocol === "https:" && redirect.hostname.length > 0;
    const isLoopbackHttp =
      redirect.protocol === "http:" &&
      (redirect.hostname === "localhost" ||
        redirect.hostname === "127.0.0.1" ||
        redirect.hostname === "[::1]" ||
        redirect.hostname === "::1");
    if ((!isHttps && !isLoopbackHttp) || redirect.username !== "" || redirect.password !== "") {
      return false;
    }
    if (redirect.pathname.length <= 1) return false;
  }
  return true;
}

export function readGitHubChallenge(value: unknown): ControllerGitHubChallenge {
  const item = value as Partial<ControllerGitHubChallenge> | null;
  if (typeof item?.transactionId !== "string" || !item.transactionId || typeof item.authorizationUrl !== "string" ||
      !isValidGitHubAuthUrl(item.authorizationUrl) ||
      typeof item.pollIntervalSeconds !== "number" || item.pollIntervalSeconds <= 0) {
    throw new ControllerError("unavailable", "The account service returned an invalid GitHub authorization.");
  }
  return { transactionId: item.transactionId, authorizationUrl: item.authorizationUrl, pollIntervalSeconds: item.pollIntervalSeconds };
}

export function readGitHubPoll(value: unknown, readAccount: (value: unknown) => ControllerAccount | null): ControllerGitHubPoll {
  const item = value as { status?: string; account?: unknown } | null;
  if (item?.status === "pending" || item?.status === "expired") return { status: item.status };
  if (item?.status === "authorized") {
    const account = readAccount(item.account);
    if (account?.accountId && account.deviceId) return { status: "authorized", account };
  }
  throw new ControllerError("unavailable", "The account service returned an invalid GitHub sign-in status.");
}

/** A verification code the server sent. Hand it back to `verifyCode` unchanged. */
export interface ControllerCodeChallenge {
  /** Opaque handle of the pending sign-in (the port's, not a secret to show). */
  challengeId: string;
  /** The address the code went to, as the server normalized it. */
  email: string;
  /** How many digits the code has. */
  codeLength: number;
  /** Seconds before another code may be requested. */
  retryAfterSeconds: number;
  /** When the pending sign-in expires (epoch milliseconds), when known. */
  expiresAt: number | null;
}

/**
 * One device of the account the controller may drive. Every field is the
 * server's: the shell sorts nothing out and decides nothing about reachability.
 */
export interface ControllerDevice {
  deviceId: string;
  /** The name to show (the user's alias when set). */
  name: string;
  /** Directory kind (`desktop`, `cli`, ...), when known. */
  kind: string | null;
  /** Operating system label, when known. */
  os: string | null;
  /** Device model, when known. */
  model: string | null;
  /** The OpenBitFun build the device last reported. */
  clientVersion: string | null;
  /** Whether the server sees the device online now. */
  online: boolean;
  /** Last time the server saw it (epoch milliseconds). */
  lastSeenAt: number | null;
  /** Whether `connect` may be tried now. */
  connectable: boolean;
  /**
   * Why it cannot be connected (`offline`, `update_required`, ...) and the
   * server's sentence for it; `null` while connectable.
   */
  unavailable: { code: string; message: string } | null;
  /**
   * The Link route (`direct_lan`, `direct_ipv4`, `direct_ipv6`, `relayed_peer`,
   * `relayed_server`) when the port knows it; `null` otherwise (the web port
   * goes through the server and has no route of its own).
   */
  route: string | null;
}

/** Maximum foreground backoff between account-device handshake attempts. */
export const ACTIVE_RETRY_CAP_MS = 5_000;

/** How `connect` opens the connection. */
export interface ControllerConnectOptions {
  /**
   * Hello as a fleet client with this vector cursor (shared: the connection
   * advances it). A port that cannot pass it connects plainly.
   */
  fleet?: FleetHello;
  /** Cancels a pending handshake when another fleet entry wins. */
  signal?: AbortSignal;
}

/** A live backend connection to one device. */
export interface ControllerConnection extends BackendConnection {
  /** The device this connection drives. */
  readonly deviceId: string;
  /** Closes the connection for good (no reconnect). */
  close(): void;
}

/** Stable failure codes a port rejects with; the shell maps them to copy. */
export type ControllerErrorCode =
  /** The email address was refused. */
  | "invalid_email"
  /** The code was wrong, expired or used up. */
  | "invalid_code"
  /** Too many attempts; `retryAfterSeconds` says when to retry. */
  | "rate_limited"
  /** The session ended (signed out elsewhere, revoked, expired). */
  | "signed_out"
  /** The device is not reachable now (offline, network trouble). */
  | "unreachable"
  /** The device or the server cannot do this (an older build). */
  | "unsupported"
  /** The service is unavailable; retry later. */
  | "unavailable"
  /** The request never reached the server. */
  | "network"
  /**
   * The device ships no web UI, or is too old to hand one out
   * (`ui_bundle_unavailable`, or no `ui_bundle_manifest` command).
   */
  | "device_ui_unavailable"
  /** The device's UI manifest is newer than this page reads; reload the page. */
  | "page_outdated"
  /** A file of the device's UI failed verification (`detail` names it); nothing ran. */
  | "ui_verification_failed"
  /** A file of the device's UI could not be loaded (`detail` names it). */
  | "ui_load_failed";

/** The error every port method rejects with. `message` is the server's sentence. */
export class ControllerError extends Error {
  readonly code: ControllerErrorCode;
  readonly retryAfterSeconds: number | null;
  /** What the failure is about (the file of a UI that failed verification), when the code has one. */
  readonly detail: string | null;

  constructor(
    code: ControllerErrorCode,
    message: string,
    retryAfterSeconds: number | null = null,
    detail: string | null = null,
  ) {
    super(message);
    this.name = "ControllerError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.detail = detail;
  }
}

/** Reads the code of any rejection a port produced (`unavailable` for anything else). */
export function controllerErrorCode(error: unknown): ControllerErrorCode {
  if (error instanceof ControllerError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case "invalid_email":
    case "invalid_code":
    case "rate_limited":
    case "signed_out":
    case "unreachable":
    case "unsupported":
    case "unavailable":
    case "network":
    case "device_ui_unavailable":
    case "page_outdated":
    case "ui_verification_failed":
    case "ui_load_failed":
      return code;
    default:
      return "unavailable";
  }
}

/**
 * Where a connected device's UI runs. `here`: this page drives it (a native
 * app, or a page that already runs the device's own UI). `away`: the device
 * ships another UI, and `open()` leaves this page for it.
 */
export type ControllerUiPlacement =
  | { kind: "here"; checkInBackground?: boolean }
  | { kind: "away"; open(): Promise<void> };

/** A newer or changed web UI bundle advertised by the connected device or fleet. */
export interface ControllerUiUpdate {
  readonly bundleId: string;
  readonly version: string | null;
  /** Stores the bundle, refreshes the pool cookie, and navigates to the new UI. */
  apply(): Promise<void>;
}

/** How this page was started, beyond the signed-in session. */
export interface ControllerLaunchState {
  /** The device this page was opened for (the web handoff), to connect straight away. */
  deviceId: string | null;
  /** The user asked to see the device list (Switch device), so pick nothing. */
  showDevices: boolean;
  /** Why the previous page came back here (a UI file failed), to show first. */
  failure: ControllerError | null;
}

/** Progress reported by a controller-local remote desktop file worker. */
export interface DesktopFileStatus {
  phase: "preparing" | "transferring" | "paused" | "completed" | "cancelled" | "failed";
  name: string;
  totalBytes: number;
  transferredBytes: number;
  notice?: string | null;
  /** Confirmed controller-local desktop download. No path is returned by a peer. */
  destinationPath?: string | null;
}

export type DesktopFileIntent =
  | { action: "send"; name: string }
  | { action: "receive" | "status" | "pause" | "resume" | "cancel" };

/** Stages a system picker selection in the phone's sandbox. Never accepts a peer path. */
export interface ControllerDesktopFiles {
  pick(selectionId: string, kind: "file" | "photo", isCurrent: () => boolean): Promise<string | null>;
  share(selectionId: string, name: string, title: string, isCurrent: () => boolean): Promise<boolean>;
  discard(selectionId: string, name: string): Promise<void>;
  dispatch(tunnelId: number, sessionId: string, selectionId: string, intent: DesktopFileIntent): Promise<DesktopFileStatus>;
}

/** Loopback TCP tunnel over OpenBitFun Link for mobile Remote Desktop streaming. */
export interface ControllerTcpTunnel {
  readonly files?: ControllerDesktopFiles;
  /** Supply a file session only when the host negotiated an interactive file channel. */
  open(targetDeviceId: string, remotePort: number, fileSessionId?: string): Promise<{ tunnelId: number; localPort: number }>;
  close(tunnelId: number): Promise<void>;
}

export interface ControllerPort {
  readonly kind: ControllerKind;
  readonly github?: ControllerGitHubSignIn;
  /** Optional Link TCP tunnel for mobile native apps (iOS / Android / HarmonyOS). */
  readonly remoteDesktopTunnel?: ControllerTcpTunnel;
  /** The account this controller is still signed in to, or `null`. */
  restore(): Promise<ControllerAccount | null>;
  /** Sends a sign-in code to `email`. `locale` is the email's language (`en-US`, `zh-CN`, ...). */
  requestCode(email: string, options?: { locale?: string }): Promise<ControllerCodeChallenge>;
  /** Completes the sign-in with the code, registering this controller's device key. */
  verifyCode(challenge: ControllerCodeChallenge, code: string): Promise<ControllerAccount>;
  /** Signs this controller out (its device credential is revoked; other devices stay signed in). */
  signOut(): Promise<void>;
  /** The account's devices, as the server lists them. */
  listDevices(): Promise<ControllerDevice[]>;
  /** Startup list and ranking from the same route snapshot, when provided. */
  openingDevices?(): Promise<{ devices: ControllerDevice[]; entryCandidates: string[] }>;
  /**
   * Opens an authenticated OBP connection to `deviceId`. Resolves once the
   * device answered `hello`; rejects with a `ControllerError` otherwise.
   */
  connect(deviceId: string, options?: ControllerConnectOptions): Promise<ControllerConnection>;
  /**
   * The account's runtime hosts this client may enter the fleet through, best
   * first, as the server (the gateway's `entryCandidates`) or the native module
   * ranked them. A port without it (an older server or module) connects to one
   * device as before (`controller/fleetEntry.ts`).
   */
  entryCandidates?(): Promise<string[]>;
  /** How this page was started; a port without one starts plainly. */
  launchState?(): Promise<ControllerLaunchState>;
  /**
   * Where the UI of the device behind `connection` runs; a port without one
   * always drives the device here. Rejects with a `ControllerError`
   * (`device_ui_unavailable`, `page_outdated`, `unsupported`, ...).
   */
  placeUi?(connection: ControllerConnection): Promise<ControllerUiPlacement>;
  /**
   * Checks whether the connected device or its fleet now ships a different web
   * UI bundle than this page is running (e.g. after a CLI or desktop update).
   * Returns `null` when up to date or unavailable.
   */
  checkUiUpdate?(connection: ControllerConnection): Promise<ControllerUiUpdate | null>;
  /**
   * Leaves the device for the device list. Resolves `true` when the page
   * itself goes away for that (a device's UI page goes back to the launcher).
   */
  leave?(): Promise<boolean>;
}

let installed: ControllerPort | null = null;

/**
 * Installs the controller port before the app mounts (the phone app's entry,
 * or `servedBackend.ts` for a page the domain served). The UI shows the
 * controller shell when one is installed.
 */
export function installControllerPort(port: ControllerPort | null): void {
  installed = port;
}

/** The installed controller port, if this client is a controller. */
export function controllerPort(): ControllerPort | null {
  return installed;
}

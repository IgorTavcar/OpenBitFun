// The app-side bridge: the only door from the scenes and stores to a backend
// and to the shell around the window. Scenes never call `host` directly.
//
// Two things are injected before the app mounts, each with a default:
// - the backend connection (`installBackendConnection`): by default the legacy
//   page host (`host.js`: Tauri IPC in the desktop webview, fixtures elsewhere);
//   the native desktop installs its in-process connection instead.
// - the window shell (`installWindowShell`): by default the Tauri webview's;
//   the native desktop installs the NSH desktop shell.

import { computed, effect, signal, untracked } from "nsh";
import {
  errorMessageOf,
  type BackendConnection,
  type BackendEvent,
  type ConnectionState,
  type TransportKind,
} from "./backendConnection";
import {
  advanceFleetCursor,
  EVENTS_DROPPED_EVENT as FLEET_EVENTS_DROPPED,
  fleetCursorHasSeen,
  type FleetCursor,
  type FleetHelloAnswer,
} from "./fleetTypes";
import type { FleetOwnerEntity } from "./generated/peerSurface";
import { controllerPort } from "./controller/controllerPort";
import { createHostPageConnection } from "./hostPageConnection";
import { commandUnknownToHostVersion, HostCommandUnavailableError } from "./hostCommands";
import { fleetRouteFor } from "./peerRouting";
import { createTextChunkCoalescer, TEXT_CHUNK_EVENT, type TextChunkCoalescer } from "./textChunkCoalescer";
import {
  createHostPageShell,
  type BinaryFileExport,
  type ShellActions,
  type TextFileExport,
  type WindowChromeSink,
  type WindowShell,
} from "./windowShell";

export type { TransportKind, ConnectionState } from "./backendConnection";
export type { WindowChromeState, ShellActions } from "./windowShell";

// ── Backend connection ───────────────────────────────────────────────────────

const pageConnection = createHostPageConnection();
const activeConnection = signal<BackendConnection>(pageConnection);
// (The page host is never a fleet entry; `watchReadyFleet` runs for installed connections.)

/** What an event listener learns besides the payload. */
export interface EventMeta {
  /**
   * The device the event comes from: the frame's origin on a fleet stream, the
   * entry's own device id for its untagged events, and `""` on a connection
   * without the fleet layer (one backend, one device).
   */
  origin: string;
  /** The origin's backend instance, when the stream names it. */
  originInstance: string | null;
  /** The origin's own seq, when the stream numbers events. */
  seq: number | null;
}

/** Options of one command call. */
export interface InvokeCommandOptions {
  /**
   * The device that runs the command on a fleet connection. Omitted, the owner
   * of the id the command acts on is used, else the device context. Plain
   * connections ignore it unless a routing guard below is set.
   */
  target?: string | null;
  /** A captured fleet route must never become a plain call after reconnect. */
  requireFleet?: boolean;
  /** Only send a direct call to the connected controller peer named by target. */
  requireTarget?: boolean;
  /** Recheck after waiting for the handshake, before dispatching the command. */
  isCurrent?: () => boolean;
}

type EventListener = (payload: unknown, meta: EventMeta) => void;

const eventListeners = new Map<string, Set<EventListener>>();
let channelOpen = false;
let stopEvents: (() => void) | null = null;

/** The wire the installed connection uses; the legacy page host reports `tauri` or `dev`. */
export const transport = computed<TransportKind>(() => activeConnection().kind);
/** Where the backend connection stands. */
export const connectionState = computed<ConnectionState>(() => activeConnection().state());
/** Why the connection failed or is reconnecting; `""` otherwise. */
export const connectionError = computed<string>(() => activeConnection().error());

export function transportKind(): TransportKind {
  return transport();
}

/** The installed connection, for code that must read its `ready()` or `lastSeq()`. */
export function backendConnection(): BackendConnection {
  return activeConnection();
}

// ── Fleet ────────────────────────────────────────────────────────────────────
//
// A backend whose handshake answered `fleet` is a fleet entry: every account
// device is reached through it (`fleet_call`), and its stream tags events with
// their origin device. A backend without it is an older host, and the UI keeps
// today's single-device behavior.
//
// The answer says the host speaks the fleet protocol, not that its device
// network runs: a runtime host serves its own commands through `fleet_call`
// with or without the network (signed out, network off or still starting, the
// native desktop runs a local-only fleet over itself), so the mode never flips
// when the network comes or goes. Only a call aimed at another device then
// answers `fleet_device_offline: <id> (device_network_off)`, which
// `localizeHostError` turns into a readable sentence.

/** The `fleet` member of a connection's ready info (for wires without a live hello). */
const readyFleet = signal<FleetHelloAnswer | null>(null);
/** The entry device id other code learned (the navigator's own row, the entry candidate). */
const entryDeviceHint = signal<string | null>(null);
/**
 * Reconciled entry device id when the native host adopted a new account device id
 * after `ready()` resolved. Keyed to the hello's original id so failover to a new
 * entry invalidates it immediately.
 */
const adoptedEntryOverride = signal<{ forHelloId: string; deviceId: string } | null>(null);

/** The fleet answer of the installed connection, or `null` (an older backend). */
export const fleetHello = computed<FleetHelloAnswer | null>(() => {
  const connection = activeConnection();
  return connection.fleet?.() ?? readyFleet();
});

/** True while the installed connection is a fleet entry. */
export const fleetActive = computed<boolean>(() => fleetHello() !== null);

/** The entry's own device id: its hello's (reconciled if adopted on native), else what the fleet index or entry walker said. */
export const entryDeviceId = computed<string | null>(() => {
  const helloId = fleetHello()?.deviceId ?? null;
  if (helloId) {
    const override = adoptedEntryOverride();
    if (override && override.forHelloId === helloId) return override.deviceId;
    return helloId;
  }
  return entryDeviceHint();
});

/** Records the entry's device id when the handshake did not name it (fleet store, entry walker). */
export function noteFleetEntryDevice(deviceId: string | null): void {
  if (entryDeviceHint() !== deviceId) entryDeviceHint.set(deviceId);
}

/**
 * Reconciles the native host's entry device id when the backend adopted a new
 * device id after `ready()` (for example restoring an account session on startup).
 */
export function noteAdoptedEntryDevice(deviceId: string | null): void {
  const helloId = fleetHello()?.deviceId ?? null;
  if (!helloId || !deviceId || deviceId === helloId) {
    if (adoptedEntryOverride() !== null) adoptedEntryOverride.set(null);
    return;
  }
  const current = adoptedEntryOverride();
  if (current?.forHelloId === helloId && current.deviceId === deviceId) return;
  adoptedEntryOverride.set({ forHelloId: helloId, deviceId });
}

let readDeviceContext: () => string | null = () => null;
const ownerLookups: Partial<Record<FleetOwnerEntity, (id: string) => string | null>> = {};

function resolveOwner(entity: FleetOwnerEntity, id: string): string | null {
  return ownerLookups[entity]?.(id) ?? null;
}

/** The state module tells the bridge which device the UI is looking at (the default target). */
export function setFleetDeviceContextReader(reader: () => string | null): void {
  readDeviceContext = reader;
}

/**
 * Tells the bridge which device owns an id of one entity kind (the fleet store
 * for sessions and workspaces, the terminal store for terminals), so a command
 * acting on it is addressed to that device.
 */
export function setFleetOwnerLookup(entity: FleetOwnerEntity, lookup: (id: string) => string | null): void {
  ownerLookups[entity] = lookup;
}

/** The device a command runs on by default: the device context, else the entry. */
export function fleetDeviceContext(): string | null {
  return readDeviceContext() || entryDeviceId();
}

let readyFleetSettled = false;

function watchReadyFleet(connection: BackendConnection): void {
  readyFleet.set(null);
  readyFleetSettled = false;
  if (connection.fleet) return;
  void connection.ready().then(
    info => {
      if (activeConnection() !== connection) return;
      readyFleet.set(info.fleet ?? null);
      readyFleetSettled = true;
    },
    () => {
      if (activeConnection() === connection) readyFleetSettled = true;
    },
  );
}

const HANDSHAKE_WAIT_MS = 30_000;

/**
 * Whether the installed connection has yet to say if it is a fleet entry, so a
 * command is addressed the right way from the first call. Only connections
 * whose calls wait for their handshake anyway are waited for (a WebSocket or
 * entry walker before its hello, the native host before its ready info); the
 * page host and an idle controller connection answer at once, as before.
 */
export function fleetHandshakePending(): boolean {
  const connection = activeConnection();
  return connection.fleet
    ? connection.fleet() === null && connection.state() === "connecting"
    : (connection.kind === "native" || connection.kind === "mesh") && !readyFleetSettled;
}

/** Resolves once `fleetHandshakePending()` is over (or after the handshake wait). */
export async function settleFleetHandshake(): Promise<void> {
  if (!fleetHandshakePending()) return;
  const connection = activeConnection();
  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    connection.ready().then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, HANDSHAKE_WAIT_MS);
    }),
  ]);
  if (timer !== null) clearTimeout(timer);
}

/**
 * Replaces the backend connection. Call it before the app mounts (the native
 * desktop entry does); an already open event channel moves to the new one.
 */
export function installBackendConnection(connection: BackendConnection): void {
  const previous = activeConnection();
  if (previous === connection) return;
  stopEvents?.();
  stopEvents = null;
  stopFleetEventPoll();
  for (const event of eventListeners.keys()) previous.unwatch?.(event);
  activeConnection.set(connection);
  entryDeviceHint.set(null);
  adoptedEntryOverride.set(null);
  watchReadyFleet(connection);
  clearTextChunks();
  // A synchronous effect on activeConnection may already have opened the
  // first subscription. Move an existing channel only if no one did so.
  if (channelOpen && !stopEvents) {
    stopEvents = subscribeToConnection(connection);
    for (const event of eventListeners.keys()) connection.watch?.(event);
    startFleetEventPollIfNeeded();
  }
  // Starting is the connection's; reading it here moves its state off `connecting`.
  void connection.ready().catch(() => undefined);
}

async function invokeOn(
  connection: BackendConnection,
  command: string,
  args: Record<string, unknown> | undefined,
  positional: boolean,
  action: string,
): Promise<unknown> {
  try {
    return await connection.invoke(command, args, { positional });
  } catch (error) {
    const missing = commandUnknownToHostVersion(error);
    const inner = command === "fleet_call" ? (args?.request as { command?: unknown } | undefined)?.command : undefined;
    if (missing && (missing === command || missing === inner)) {
      // The locale runtime itself uses the bridge to load the host's preferences.
      const { tr } = await import("./i18n");
      throw new HostCommandUnavailableError(missing, tr("error.hostFeatureNeedsUpdate"), error);
    }
    if (errorMessageOf(error)) throw error;
    throw new Error(`${action} failed`);
  }
}

/** A native phone port still relays to another machine. */
export function localDesktopSettingsAvailable(): boolean {
  return !controllerPort() && activeConnection().kind === "native";
}

/** The host indicator belongs to the local native backend. The same close
 * command is also used by remote viewers, where normal fleet routing applies. */
export async function invokeIncomingDesktop<T>(
  connection: BackendConnection,
  request?: { sessionId: string; reason: "disconnected_by_host" },
): Promise<T> {
  if (!localDesktopSettingsAvailable() || connection !== activeConnection()) {
    throw new Error("viewer_disconnected");
  }
  const command = request ? "remote_desktop_close" : "remote_desktop_host_status";
  return await invokeOn(connection, command, request ? { request } : {}, !request, command) as T;
}

export type DesktopSetupAction = "check" | "request_screen" | "request_input";
export type DesktopSetupStatus = "ready" | "needs_screen" | "needs_input" | "portal_consent";

/** A remote capability probe must never become a local permission request. */
export async function invokeLocalDesktopSetup(
  connection: BackendConnection, action: DesktopSetupAction,
): Promise<DesktopSetupStatus> {
  if (!localDesktopSettingsAvailable() || connection !== activeConnection()) {
    throw new Error("permission_request_unsupported");
  }
  const command = "remote_desktop_local_setup";
  const result = await invokeOn(connection, command, { request: { action } }, action === "check", command);
  switch (result) {
    case "ready": case "needs_screen": case "needs_input": case "portal_consent": return result;
    default: throw new Error("stream_probe_failed");
  }
}

/** A device password must never wait for fleet routing or follow a new
 * connection. Pin both this setting and its status to the native process. */
export async function invokeLocalUnlock<T>(
  connection: BackendConnection,
  request?: { enabled: boolean; password: string | null; username: string | null },
): Promise<T> {
  if (!localDesktopSettingsAvailable() || connection !== activeConnection()) {
    throw new Error("unlock_unsupported_platform");
  }
  const command = request ? "remote_desktop_set_unlock" : "remote_desktop_unlock_status";
  return await invokeOn(connection, command, request ? { request } : {}, !request, command) as T;
}

/** A local viewer belongs to the connection that created it. A retired
 * connection may only tear its own viewer down, never authorize new work. */
export async function invokeLocalViewer<T>(
  connection: BackendConnection,
  command: "remote_desktop_local_viewer_open" | "remote_desktop_local_viewer_close" | "remote_desktop_local_prepare_paste",
  request: Record<string, unknown>,
): Promise<T> {
  if (connection.kind === "websocket" || connection.kind === "mesh" ||
      (command !== "remote_desktop_local_viewer_close" && connection !== activeConnection())) {
    throw new Error("viewer_disconnected");
  }
  return await invokeOn(connection, command, { request }, false, command) as T;
}

/** Clipboard, attachment and remote desktop file paths belong to this native
 * controller. Pin the original transport even if fleet discovery finishes or
 * the selected device changes. */
export async function invokeDesktopPaste<T>(
  connection: BackendConnection,
  command: "paste_files" | "paste_controller_files" | "stage_controller_attachments"
    | "remote_desktop_local_transfer" | "reveal_in_explorer",
  request: Record<string, unknown>,
): Promise<T> {
  if (connection !== activeConnection() || connection.kind === "websocket" || connection.kind === "mesh") {
    const { tr } = await import("./i18n");
    throw new Error(tr("files.pasteConnectionChanged"));
  }
  return await invokeOn(connection, command, { request }, false, command) as T;
}

/**
 * Runs an `OperatorOnly` command directly against the local native desktop
 * backend (`Scope::Owner`) when the caller already verified the workspace lives
 * on this machine; remote transports fall through to normal fleet routing so
 * peer hosts return their explicit scope refusal.
 */
export async function invokeLocalOwnerCommand<T>(
  action: string,
  request?: Record<string, unknown>,
  options?: InvokeCommandOptions,
): Promise<T> {
  if (fleetHandshakePending()) await settleFleetHandshake();
  const connection = activeConnection();
  const args = request === undefined || request === null ? undefined : { request };
  if (connection.kind !== "websocket" && connection.kind !== "mesh") {
    return (await invokeOn(connection, action, args, false, action)) as T;
  }
  return runCommand<T>(action, args, false, options);
}

async function runCommand<T>(
  action: string,
  args: Record<string, unknown> | undefined,
  positional: boolean,
  options: InvokeCommandOptions | undefined,
): Promise<T> {
  if (fleetHandshakePending()) await settleFleetHandshake();
  if (options?.isCurrent && !options.isCurrent()) throw new Error("entry_lost");
  if (options?.requireTarget && !options.target) throw new Error("fleet_target_required");
  const connection = activeConnection();
  const fleet = fleetActive();
  if (fleet) {
    const route = fleetRouteFor(action, args, {
      target: options?.target ?? null,
      ownerOf: resolveOwner,
      deviceContext: fleetDeviceContext,
    });
    if (route) return (await invokeOn(connection, route.command, route.args, false, action)) as T;
  }
  // A disconnected entry walker could otherwise queue a plain call and send
  // it to a different peer when the next candidate connects.
  if (options?.target && ((!fleet && options.requireFleet) || (options.requireTarget &&
      (connection.state() !== "connected" || connection.deviceId !== options.target)))) {
    throw new Error(`fleet_device_offline: ${options.target} (device_network_off)`);
  }
  return (await invokeOn(connection, action, args, positional, action)) as T;
}

/**
 * Runs one backend command. Every desktop command takes a single `request`
 * object, so callers pass the request body and never the transport envelope.
 *
 * On a fleet connection the command is addressed to a device (`options.target`,
 * else the owner of the id it acts on, else the device context) and sent as
 * `fleet_call`; the entry's own fleet verbs and controller-local commands go
 * plain. Without the fleet layer there is one backend and one device. The
 * command never falls back to local product data.
 */
export function invokeCommand<T>(
  action: string,
  request?: Record<string, unknown>,
  options?: InvokeCommandOptions,
): Promise<T> {
  return runCommand<T>(action, request === undefined || request === null ? undefined : { request }, false, options);
}

/**
 * Runs a command whose Tauri signature is not the `request` struct (the account
 * and device commands take positional arguments), passing the arguments as they
 * are.
 *
 * The positional commands that drive a session belong to whichever host runs the
 * turn — `submit_user_answers` must reach the tool future that is waiting, and an
 * MCP or ACP server is started where its files are. So this takes the same
 * routes as `invokeCommand`, only with the arguments unwrapped.
 */
export function invokeRawCommand<T>(
  action: string,
  params?: Record<string, unknown>,
  options?: InvokeCommandOptions,
): Promise<T> {
  return runCommand<T>(action, params ?? undefined, true, options);
}

function metaOf(origin: string | undefined, originInstance?: string, seq?: number): EventMeta {
  return {
    origin: origin || (fleetActive() ? (entryDeviceId() ?? "") : ""),
    originInstance: originInstance ?? null,
    seq: typeof seq === "number" ? seq : null,
  };
}

function deliverToListeners(event: string, payload: unknown, meta: EventMeta): void {
  const listeners = eventListeners.get(event);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener(payload, meta);
    } catch (error) {
      console.error(`event listener failed for ${event}`, error);
    }
  }
}

function dispatchEvent(event: string, payload: unknown, item?: Omit<BackendEvent, "event" | "payload">): void {
  if (fleetActive()) {
    // A fleet stream is attributed by origin; nothing is filtered out here.
    deliverToListeners(event, payload, metaOf(item?.origin, item?.originInstance, item?.seq));
    return;
  }
  deliverToListeners(event, payload, metaOf(undefined, undefined, item?.seq));
}

// Wires that deliver every chunk as emitted get the same per-frame merge `host.js`
// does, one merge per origin (a fleet stream has no order across origins).
const MAX_TEXT_CHUNK_ORIGINS = 32;
const textChunksByOrigin = new Map<string, TextChunkCoalescer>();

function textChunksFor(origin: string, originInstance: string | undefined): TextChunkCoalescer {
  const key = `${origin}\u0000${originInstance ?? ""}`;
  let coalescer = textChunksByOrigin.get(key);
  if (!coalescer) {
    // Evict stale coalescers from earlier instances of the same origin.
    const prefix = `${origin}\u0000`;
    for (const [existingKey, existing] of textChunksByOrigin) {
      if (existingKey.startsWith(prefix)) {
        existing.clear();
        textChunksByOrigin.delete(existingKey);
      }
    }
    coalescer = createTextChunkCoalescer((event, payload) =>
      dispatchEvent(event, payload, origin ? { origin, ...(originInstance ? { originInstance } : {}) } : undefined),
    );
    textChunksByOrigin.set(key, coalescer);
    while (textChunksByOrigin.size > MAX_TEXT_CHUNK_ORIGINS) {
      const oldestKey = textChunksByOrigin.keys().next().value;
      if (oldestKey === undefined) break;
      textChunksByOrigin.get(oldestKey)?.clear();
      textChunksByOrigin.delete(oldestKey);
    }
  }
  return coalescer;
}

function clearTextChunks(): void {
  for (const coalescer of textChunksByOrigin.values()) coalescer.clear();
  textChunksByOrigin.clear();
}

/**
 * Text chunks go through the per-origin merge; every other event releases that
 * origin's pending chunks first and is delivered with its own seq and origin.
 */
function deliverItem(item: BackendEvent, merge: boolean): void {
  if (!merge) {
    dispatchEvent(item.event, item.payload, item);
    return;
  }
  if (item.event === TEXT_CHUNK_EVENT) {
    textChunksFor(item.origin ?? "", item.originInstance).push(item.event, item.payload);
    return;
  }
  textChunksByOrigin.get(`${item.origin ?? ""}\u0000${item.originInstance ?? ""}`)?.flush();
  dispatchEvent(item.event, item.payload, item);
}

function deliverBatch(batch: readonly BackendEvent[]): void {
  const merge = activeConnection().coalescesTextChunks !== true;
  for (const item of batch) deliverItem(item, merge);
}

// A queued batch may still finish after unsubscribe. It must never be
// attributed to a replacement connection's device or event cursor.
function subscribeToConnection(connection: BackendConnection): () => void {
  let subscribed = true;
  const stop = connection.subscribe(batch => {
    if (subscribed && activeConnection() === connection) deliverBatch(batch);
  });
  return () => {
    subscribed = false;
    stop();
  };
}

// ── Peer origins on the native desktop ───────────────────────────────────────
//
// The native desktop's in-process stream carries only its own events. On a
// fleet entry it long-polls `fleet_events {cursor, waitMs}` for every other
// origin; the cursor is per origin and drops what was already delivered.

const FLEET_EVENTS_WAIT_MS = 25_000;
let fleetPoll: { stop(): void } | null = null;

function stopFleetEventPoll(): void {
  fleetPoll?.stop();
  fleetPoll = null;
}

function startFleetEventPollIfNeeded(): void {
  const connection = activeConnection();
  if (fleetPoll || !channelOpen || connection.kind !== "native" || !fleetActive()) return;
  let stopped = false;
  fleetPoll = { stop: () => (stopped = true) };
  const cursor: FleetCursor = {};
  void (async () => {
    let backoffMs = 250;
    while (!stopped && activeConnection() === connection && fleetActive()) {
      let answer: { events?: unknown };
      try {
        answer = ((await connection.invoke(
          "fleet_events",
          { request: { cursor, waitMs: FLEET_EVENTS_WAIT_MS } },
          { positional: false },
        )) ?? {}) as { events?: unknown };
        backoffMs = 250;
      } catch (error) {
        if (stopped) return;
        console.warn(`Fleet event poll failed: ${errorMessageOf(error)}`);
        await new Promise(resolve => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(10_000, backoffMs * 2);
        continue;
      }
      if (stopped || activeConnection() !== connection) return;
      const self = entryDeviceId();
      const frames: BackendEvent[] = [];
      for (const raw of Array.isArray(answer.events) ? answer.events : []) {
        const frame = (raw ?? {}) as Record<string, unknown>;
        const origin = typeof frame.origin === "string" ? frame.origin : "";
        const instance = typeof frame.originInstance === "string" ? frame.originInstance : "";
        if (!origin || typeof frame.event !== "string" || origin === self) continue;
        const seq = typeof frame.seq === "number" ? frame.seq : undefined;
        if (seq !== undefined && frame.event === FLEET_EVENTS_DROPPED) {
          // The origin skipped ahead: its cursor restarts at the notice's own seq.
          cursor[origin] = { instanceId: instance, seq };
        } else if (seq !== undefined) {
          if (fleetCursorHasSeen(cursor, origin, instance, seq)) continue;
          advanceFleetCursor(cursor, origin, instance, seq);
        }
        frames.push({ event: frame.event, payload: frame.payload ?? null, origin, originInstance: instance, seq });
      }
      for (const item of frames) deliverItem(item, true);
    }
  })();
}

// The poll follows the fleet answer, which a native connection reports through `ready()`.
effect(() => {
  const active = fleetActive();
  untracked(() => {
    if (active) startFleetEventPollIfNeeded();
    else stopFleetEventPoll();
  });
});

/** Opens the single backend event channel. Safe to call more than once. */
export function openHostEventChannel(): void {
  if (channelOpen) return;
  channelOpen = true;
  stopEvents = subscribeToConnection(activeConnection());
  startFleetEventPollIfNeeded();
}

/**
 * Subscribes one backend event; the returned function unsubscribes. The
 * listener's second argument says which device the event comes from.
 */
export function listenEvent<T>(event: string, listener: (payload: T, meta: EventMeta) => void): () => void {
  openHostEventChannel();
  let listeners = eventListeners.get(event);
  if (!listeners) {
    listeners = new Set();
    eventListeners.set(event, listeners);
    activeConnection().watch?.(event);
  }
  const entry = listener as EventListener;
  listeners.add(entry);
  return () => {
    const current = eventListeners.get(event);
    if (!current) return;
    current.delete(entry);
    if (current.size === 0) {
      eventListeners.delete(event);
      if (event === TEXT_CHUNK_EVENT) clearTextChunks();
      activeConnection().unwatch?.(event);
    }
  };
}

// ── Window shell ─────────────────────────────────────────────────────────────

let shell: WindowShell = createHostPageShell({
  invokeCommand,
  listenEvent,
  noteTransport: kind => {
    if (kind === "tauri" || kind === "dev") pageConnection.noteTransport(kind);
  },
});
const shellRevision = signal(0);
let windowChromeProbe: Promise<void> | null = null;

/** Installs the window shell and rebinds any mounted shell integrations. */
export function installWindowShell(next: WindowShell): void {
  const rebindNativeShell = shell.id === "nsh-desktop" || next.id === "nsh-desktop";
  shell = next;
  windowChromeProbe = null;
  if (rebindNativeShell) shellRevision.update(revision => revision + 1);
}

/** Binds a component's window handlers to the current native shell instance. */
export function bindWindowShell(bind: () => void): void {
  if (shell.id === "nsh-desktop") {
    effect(() => {
      shellRevision();
      untracked(bind);
    });
  } else {
    bind();
  }
}

/** True only in a native macOS window whose traffic lights sit over the app's bar. */
export const macOverlayTitlebar = signal<boolean>(false);
/** True while the native macOS window is entering or inside fullscreen mode. */
export const windowFullscreen = signal<boolean>(false);
/** The host platform the window chrome probe reported (`macos`, `windows`, `linux`). */
export const windowPlatform = signal<string>("");
/** True when the page runs inside a native desktop window (not fixtures). */
export const nativeWindow = signal<boolean>(false);
/** True while the native window is maximized (Windows/Linux frame controls). */
export const windowMaximized = signal<boolean>(false);
/** Widths the system's window controls take inside a hidden title bar; `null` when the shell does not say. */
const titleBarInsets = signal<{ left: number; right: number } | null>(null);
/** The shell owns the caption controls, including when it deliberately hides them. */
const systemWindowControls = signal<boolean>(false);

/** Left inset in px required to keep top-bar chrome clear of macOS traffic lights. */
export const trafficLightInsetPx = computed<number>(() => {
  if (windowFullscreen()) return 0;
  const insets = titleBarInsets();
  if (insets) return insets.left > 0 ? Math.ceil(insets.left) + 8 : 0;
  return macOverlayTitlebar() ? 78 : 0;
});
/** Right inset in px the system's window controls take inside the app's bar (Windows, GTK). */
export const windowControlsRightInsetPx = computed<number>(() => {
  const right = titleBarInsets()?.right ?? 0;
  return !windowFullscreen() && right > 0 ? Math.ceil(right) : 0;
});
/** Draw fallback buttons only for hosts that delegate the caption to the page. */
export const pageDrawsWindowControls = computed<boolean>(
  () => nativeWindow() && windowPlatform() !== "" && windowPlatform() !== "macos" && !systemWindowControls(),
);

const chromeSink: WindowChromeSink = {
  setNative: value => nativeWindow.set(value),
  setPlatform: value => windowPlatform.set(value),
  setOverlayTitlebar: value => macOverlayTitlebar.set(value),
  setFullscreen: value => windowFullscreen.set(value),
  setMaximized: value => windowMaximized.set(value),
  setTitleBarInsets: value => titleBarInsets.set(value),
  setSystemWindowControls: value => systemWindowControls.set(value),
};

/**
 * Probes the window chrome while the app renders. Native window listeners
 * belong to the current component and are recreated when it remounts.
 */
export function initWindowChrome(): Promise<void> {
  if (shell.id === "nsh-desktop") return shell.probe(chromeSink).catch(() => undefined);
  if (!windowChromeProbe) windowChromeProbe = shell.probe(chromeSink).catch(() => undefined);
  return windowChromeProbe;
}

/** The title bar regions are declared on views (`desktop={{ windowDrag }}`), not started on press. */
/** Which shell draws this UI (`host-page`, `nsh-desktop` or `browser`). */
export function windowShellId(): WindowShell["id"] {
  return shell.id;
}

export function usesNativeDragRegions(): boolean {
  return shell.nativeDragRegions;
}

/** Shell shortcuts the native application menu carries; the page does not bind them again. */
export function shellMenuShortcutIds(): ReadonlySet<string> {
  return shell.menuShortcutIds;
}

/** The app's own updater answers in this window. */
export function inAppUpdatesAvailable(): boolean {
  return nativeWindow() && shell.inAppUpdates;
}

/** Minimizes the native window. No-op off a native window. */
export function minimizeWindow(): void {
  shell.minimize();
}

/** Asks the native window to close; the close request handler decides what happens. */
export function closeWindow(): void {
  shell.close();
}

/** Starts a native window drag when clicking empty titlebar chrome. No-op off a native window. */
export function startWindowDrag(): void {
  shell.startDrag();
}

/** Toggles window maximize/zoom on titlebar double-click. No-op off a native window. */
export function toggleWindowMaximize(): void {
  shell.toggleMaximize();
}

/** Enters or leaves full screen; rejects with the shell's reason. */
export function toggleWindowFullscreen(): Promise<void> {
  return shell.toggleFullscreen();
}

/** Whether the page (and so the window) has keyboard focus; `true` when unknown. */
export function isWindowFocused(): Promise<boolean> {
  return shell.isFocused();
}

/**
 * Opens the native folder picker on this machine. Resolves the chosen path, or
 * `null` when the user cancelled. Rejects when no native picker exists (fixtures,
 * plain browser) so the caller can say so instead of silently doing nothing.
 */
export function pickLocalDirectory(options: { title: string; defaultPath?: string }): Promise<string | null> {
  return shell.pickDirectory(options);
}

/** Native desktop selection keeps paths on the controller, including on multi-select. */
export async function pickLocalFiles(title: string): Promise<string[]> {
  if (!shell.pickFileDialog) throw new Error("unsupported_in_native_host: pickFileDialog");
  const paths = await shell.pickFileDialog({ mode: "open", title, multiple: true });
  return Array.isArray(paths) ? paths : paths ? [paths] : [];
}

export function localTextFileExport(): TextFileExport | undefined {
  return shell.textFileExport;
}

export function localBinaryFileExport(): BinaryFileExport | undefined {
  return shell.binaryFileExport;
}

/** This window's own build version (never a peer's); `null` when nothing reports one. */
export async function controllerAppVersion(): Promise<string | null> {
  try {
    const fromShell = await shell.appVersion();
    if (fromShell) return fromShell;
    return (await activeConnection().ready()).version;
  } catch {
    return null;
  }
}

/** The user asked to close the main window; returns the unsubscriber. */
export function onMainWindowCloseRequest(handler: () => void): () => void {
  return shell.onCloseRequest(handler);
}

/** Hides the main window after a close request (macOS keeps running). */
export function hideMainWindowAfterCloseRequest(): Promise<void> {
  return shell.hideAfterCloseRequest();
}

/** Hides the main window behind the tray. */
export function minimizeMainWindowToTray(): Promise<void> {
  return shell.minimizeToTray();
}

/** Quits the application. */
export function quitApplication(): Promise<void> {
  return shell.quit();
}

/** Builds the application menu and the tray around `actions`. Call while rendering. */
export function startShellIntegration(actions: ShellActions): () => void {
  return shell.startIntegration(actions);
}

/** The unread count the tray shows. */
export function setTrayUnreadCount(count: number): Promise<void> {
  return shell.setTrayUnreadCount(count);
}

/** An OS notification, where the shell has them. */
export function showSystemNotification(title: string, body: string): Promise<void> {
  return shell.showSystemNotification(title, body);
}

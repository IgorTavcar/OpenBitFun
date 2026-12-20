// Display state for a negotiated remote desktop. Native desktop and phone open
// private Link loopback endpoints. The controller backend owns session authority,
// data transfer and media adaptation. Older peers can still return a v1 viewer.

import { cleanup, Clipboard, computed, effect, lifecycle, platform, signal, untracked } from "nsh";
import {
  backendConnection, entryDeviceId, fleetActive, invokeCommand, invokeIncomingDesktop,
  invokeLocalViewer, invokeLocalUnlock, listenEvent, localDesktopSettingsAvailable,
} from "./bridge";
import { EVENTS_DROPPED_EVENT, type FleetEventsDropped } from "./fleetTypes";
import { controllerPort, type ControllerTcpTunnel } from "./controller/controllerPort";
import { controllerAccount } from "./controller/controllerStore";
import { currentLocale, localizeHostError, tr } from "./i18n";
import { pushToast } from "./ui/overlays";
import { bindDesktopFiles } from "./remoteDesktopFiles";

export type RemoteDesktopCodec = "h264" | "hevc" | "av1" | "jpeg";
export type RemoteDesktopTransportMode = "sunshine_moonlight" | "glass_link";
export type RemoteDesktopDataTransport = "auto" | "websocket";
export type RemoteDesktopRouteTier =
  | "direct_lan"
  | "direct_wan"
  | "relayed_peer"
  | "relayed_server"
  | "unknown";

export type RemoteDesktopResolution = "window" | "720p" | "1080p" | "1440p" | "4k";
export type RemoteDesktopFps = 15 | 30 | 60 | 120;
export type RemoteDesktopBitrateKbps = 2000 | 4000 | 8000 | 15000 | 30000;
export type RemoteDesktopMouseMode = "follow" | "relative" | "localCursor";
export type RemoteDesktopTouchMode = "pointAndDrag" | "mouseRelative" | "touch" | "localCursor" | "tablet";
export type RemoteDesktopShortcutId = "win" | "task_manager" | "alt_tab" | "print_screen"
  | "desktop" | "run" | "copy" | "paste" | "select_all" | "undo" | "escape" | "tab" | "delete";

export interface RemoteDesktopDisplayInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  scaleFactor: number;
  refreshHz: number;
  isPrimary: boolean;
  isVirtual: boolean;
  originX: number;
  originY: number;
}

export interface RemoteDesktopStats {
  fps: number;
  bitrateKbps: number;
  rttMs: number;
  packetLossPct: number;
  codec: RemoteDesktopCodec;
  chroma444: boolean;
  width: number;
  height: number;
  routeTier: RemoteDesktopRouteTier;
  transportMode: RemoteDesktopTransportMode;
  hardwareEncoder?: boolean | null;
  encodeMs: number;
  decodeMs: number;
  framesEncoded: number;
  framesPresented?: number;
  framesDropped?: number;
  targetKbps?: number;
  framesSkippedIdle: number;
  secureDesktopActive: boolean;
  audioEnabled: boolean;
  privacyScreenActive: boolean;
}

export interface RemoteDesktopHostSessionInfo {
  sessionId: string;
  controllerName: string;
  controllerDeviceId?: string | null;
  viewOnly?: boolean | null;
  startedAtMs: number;
  displayName: string;
  transportMode: RemoteDesktopTransportMode;
  routeTier: RemoteDesktopRouteTier;
  privacyScreenActive: boolean;
}

export interface RemoteDesktopUnlockStatus {
  enabled: boolean;
  hasPassword: boolean;
  supported: boolean;
  helperReady: boolean;
  setupReason: string | null;
  username: string;
  platform: string;
  screenLocked: boolean;
}

interface MobileClipboardLimits {
  maxImageBytes: number;
  maxTextUnits: number;
}

interface HostCapabilities {
  mobileClipboardLimits?: MobileClipboardLimits | null;
  supportsHostViewer?: boolean;
  supportsGlassLink?: boolean;
  supportsFileTransfer?: boolean;
  supportsLockAndDisconnect?: boolean;
  allowUnlockDevice?: boolean;
  screenLocked?: boolean;
}

interface RemoteOpenResponse {
  sessionId: string;
  transportMode: RemoteDesktopTransportMode;
  sunshineBasePort?: number | null;
  hostViewerPort?: number | null;
  hostViewerPath?: string | null;
  unlockedAutomatically?: boolean;
  routeTier: RemoteDesktopRouteTier;
  codec: RemoteDesktopCodec;
  chroma444: boolean;
  activeDisplay?: RemoteDesktopDisplayInfo | null;
  displays?: RemoteDesktopDisplayInfo[];
  capabilities?: HostCapabilities | null;
}

interface LocalViewerOpenResponse {
  viewerId: string;
  sessionId: string;
  viewerUrl: string;
  transportMode: RemoteDesktopTransportMode;
  routeTier: RemoteDesktopRouteTier;
  codec: RemoteDesktopCodec;
  chroma444: boolean;
  activeDisplay?: RemoteDesktopDisplayInfo | null;
  displays?: RemoteDesktopDisplayInfo[];
  unlockedAutomatically?: boolean;
  allowUnlockDevice?: boolean;
  clipboardChannelConnected?: boolean;
  supportsFileTransfer?: boolean;
  supportsLockAndDisconnect?: boolean;
}

interface ControlResponse {
  ok: boolean;
  activeDisplay?: RemoteDesktopDisplayInfo | null;
  displays?: RemoteDesktopDisplayInfo[] | null;
  stats?: RemoteDesktopStats | null;
  notice?: string | null;
  clipboardText?: string | null;
  clipboardImagePngBase64?: string | null;
  clipboardSeq?: number | null;
  clipboardChanged?: boolean;
}

export interface RemoteDesktopStreamPreferences {
  resolution: RemoteDesktopResolution;
  fps: RemoteDesktopFps;
  bitrateKbps: RemoteDesktopBitrateKbps;
  language: "zh-CN" | "en";
  dataTransport?: RemoteDesktopDataTransport;
}

export interface RemoteDesktopWebViewBridge {
  sendViewerCommand?(command: ViewerCommand): void;
  reloadStream(prefs: RemoteDesktopStreamPreferences): void;
  setMouseMode(mode: RemoteDesktopMouseMode): void;
  setTouchMode?(mode: RemoteDesktopTouchMode): void;
  openKeyboard?(): void;
  setShowStats(enabled: boolean): void;
  lockMouse(): void;
  sendShortcut(shortcut: RemoteDesktopShortcutId): void;
}

export type ViewerCommand =
  | { type: "mouse"; mode: RemoteDesktopMouseMode }
  | { type: "touch"; mode: RemoteDesktopTouchMode }
  | { type: "keyboard"; visible?: boolean }
  | { type: "keyboardInset"; bottom: number }
  | { type: "hardwareKey"; down: boolean; key: string; code: string; repeat: boolean;
      ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }
  | { type: "lock" | "release" | "resetZoom" | "close" | "state" }
  | { type: "audio" | "stats" | "pasteBarrier"; enabled: boolean }
  | { type: "pasteReady"; id: number; ok: boolean }
  | { type: "shortcut"; action: RemoteDesktopShortcutId }
  | { type: "display"; id: number }
  | { type: "quality"; maxWidth: number; maxHeight: number; targetFps: number; bitrateKbps: number };

export const remoteDesktopOpen = signal(false);
export const remoteDesktopEverOpened = signal(false);
export const remoteDesktopTarget = signal<{ deviceId: string; deviceName: string; requireFleet: boolean } | null>(null);
export const remoteDesktopPhase = signal<"idle" | "connecting" | "select_display" | "connected" | "error">("idle");
export const remoteDesktopError = signal<string | null>(null);
export const remoteDesktopInputUnavailable = signal(false);
export const remoteDesktopViewerUrl = signal<string | null>(null);
export const remoteDesktopSessionId = signal<string | null>(null);
export const remoteDesktopViewerId = signal<string | null>(null);
export const remoteDesktopDisplays = signal<RemoteDesktopDisplayInfo[]>([]);
export const remoteDesktopActiveDisplay = signal<string | null>(null);
export const remoteDesktopViewOnly = signal(false);
export const remoteDesktopViewerKeyboardVisible = signal(false);
export const remoteDesktopAudio = signal(true);
export const remoteDesktopReconnecting = signal(false);
export const remoteDesktopPlatform = signal("");
export const remoteDesktopRouteTier = signal<RemoteDesktopRouteTier>("unknown");
export const remoteDesktopTransportMode = signal<RemoteDesktopTransportMode>("sunshine_moonlight");
export const remoteDesktopDataTransport = signal<RemoteDesktopDataTransport>("auto");
export const remoteDesktopCodec = signal<RemoteDesktopCodec>("hevc");
export const remoteDesktopStats = signal<RemoteDesktopStats | null>(null);
export const remoteDesktopHostAllowUnlock = signal(false);
export const remoteDesktopHostScreenLocked = signal(false);
export const remoteDesktopUnlocking = signal(false);
export const remoteDesktopLocking = signal(false);
const lockSupported = signal(false);
export const remoteDesktopCanLock = computed(() => lockSupported() &&
  remoteDesktopPhase() === "connected" && !remoteDesktopReconnecting() &&
  remoteDesktopTransportMode() === "glass_link" && !remoteDesktopViewOnly() &&
  !remoteDesktopHostScreenLocked());

// Ephemeral viewer display & input controls owned by the desktop / mobile toolbar.
// The toolbar selects ceilings. The sender adapts within these limits.
export const remoteDesktopResolution = signal<RemoteDesktopResolution>("1080p");
export const remoteDesktopFps = signal<RemoteDesktopFps>(30);
export const remoteDesktopBitrateKbps = signal<RemoteDesktopBitrateKbps>(8000);
export const remoteDesktopClipboardSync = signal(true);
export const remoteDesktopMouseMode = signal<RemoteDesktopMouseMode>("follow");
export const remoteDesktopTouchMode = signal<RemoteDesktopTouchMode>("pointAndDrag");
export const remoteDesktopNativeTouch = signal(false);
export const remoteDesktopShowStats = signal(false);

// Local-only host setting ("Allow unlocking this device") in Settings -> Account -> Devices.
export const remoteDesktopUnlockStatus = signal<RemoteDesktopUnlockStatus | null>(null);
export const remoteDesktopUnlockLoaded = signal(false);
export const remoteDesktopUnlockSaving = signal(false);

export interface RemoteDesktopWindowHost {
  open(title: string): void;
  close(): void;
  focus(): void;
  setTitle(title: string): void;
}

const remoteDesktopWindowHost = signal<RemoteDesktopWindowHost | null>(null);
export const remoteDesktopNativeWindowAvailable = computed(() => remoteDesktopWindowHost() !== null);

export interface RemoteDesktopClipboardAdapter {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  readImagePngBase64?(): Promise<string | null>;
  writeImagePngBase64?(base64: string): Promise<void>;
}

let mobileClipboardLimits: MobileClipboardLimits | null = null;

function tooLargeForClipboard(): Error {
  return Object.assign(new Error("clipboard_too_large"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
}

function checkClipboardImageSize(base64: string, start = 0): void {
  if (!mobileClipboardLimits) return;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const bytes = Math.floor((base64.length - start) * 3 / 4) - padding;
  if (bytes > mobileClipboardLimits.maxImageBytes) throw tooLargeForClipboard();
}

const defaultClipboardAdapter: RemoteDesktopClipboardAdapter = {
  readText: () => Clipboard.readText(),
  writeText: async text => {
    if (await Clipboard.writeText(text) === "failed") throw new Error("clipboard_write_failed");
  },
  readImagePngBase64: async () => {
    if (!(await Clipboard.hasImage())) return null;
    const image = await Clipboard.readImage();
    if (!image?.url) return null;
    // Android already supplies canonical base64. Avoid duplicating a large
    // data URL into a fetch response, byte array, Buffer and another string.
    const header = /^data:image\/[\w.+-]+;base64,/i.exec(image.url);
    if (header) {
      checkClipboardImageSize(image.url, header[0].length);
      return image.url.slice(header[0].length) || null;
    }
    const response = await fetch(image.url);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (mobileClipboardLimits && bytes.length > mobileClipboardLimits.maxImageBytes) throw tooLargeForClipboard();
    return bytes.length > 0 ? Buffer.from(bytes).toString("base64") : null;
  },
  writeImagePngBase64: async base64 => {
    await Clipboard.writeImage(`data:image/png;base64,${base64}`);
  },
};

let activeClipboardAdapter: RemoteDesktopClipboardAdapter = defaultClipboardAdapter;

export function installRemoteDesktopClipboardAdapter(
  adapter: RemoteDesktopClipboardAdapter | null,
): RemoteDesktopClipboardAdapter {
  const prev = activeClipboardAdapter;
  activeClipboardAdapter = adapter ?? defaultClipboardAdapter;
  return prev;
}

let activeWebViewBridge: RemoteDesktopWebViewBridge | null = null;

export function installRemoteDesktopWindowHost(host: RemoteDesktopWindowHost | null): void {
  remoteDesktopWindowHost.set(host);
}

export function installRemoteDesktopWebViewBridge(
  bridge: RemoteDesktopWebViewBridge | null,
): RemoteDesktopWebViewBridge | null {
  const prev = activeWebViewBridge;
  activeWebViewBridge = bridge;
  return prev;
}

/** Active incoming remote desktop sessions controlling THIS desktop machine. */
export const remoteDesktopHostSessions = signal<RemoteDesktopHostSessionInfo[]>([]);

let statsTimer: ReturnType<typeof setInterval> | null = null;
let firstFrameTimer: ReturnType<typeof setTimeout> | null = null;
let clipboardTimer: ReturnType<typeof setInterval> | null = null;
let clipboardInFlight: Promise<boolean> | null = null;
let viewerConnection: ReturnType<typeof backendConnection> | null = null;
let pastePending: object | null = null;
let phoneSelection: {
  bridge: RemoteDesktopWebViewBridge;
  key: Promise<string | null>;
  timeout: ReturnType<typeof setTimeout>;
} | null = null;

function takePhoneSelection() {
  const selection = phoneSelection;
  if (selection) clearTimeout(selection.timeout);
  phoneSelection = null;
  return selection;
}
let clipboardGeneration = 0;
let clipboardFailed = false;
let clipboardRetryAfter = 0;
let clipboardInitialized = false;
let acknowledgedClipboardSeq: number | null = null;
let clipboardAccessDenied = false;
let clipboardChangePending: string | null = null;
let lastLocalClipboardKey: string | null = null;
let remoteClipboardSeq = 0;
let openSeq = 0;
let indicatorInitialized = false;
let activeMobileTunnel: { id: number; owner: ControllerTcpTunnel } | null = null;
let pendingClosePromise: Promise<void> | null = null;

function desktopRoute(deviceId: string, requireFleet = remoteDesktopTarget()?.requireFleet) {
  const target = deviceId === "local" ? undefined : deviceId;
  return { target, requireFleet, requireTarget: Boolean(target) };
}

function stopStatsPolling(): void {
  if (firstFrameTimer !== null) {
    clearTimeout(firstFrameTimer);
    firstFrameTimer = null;
  }
  if (statsTimer !== null) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
}

function stopClipboardSync(): void {
  if (clipboardTimer !== null) {
    clearInterval(clipboardTimer);
    clipboardTimer = null;
  }
  clipboardGeneration++;
  clipboardInFlight = null;
  pastePending = null;
  takePhoneSelection();
  clipboardFailed = false;
  clipboardRetryAfter = 0;
  clipboardInitialized = false;
  acknowledgedClipboardSeq = null;
  lastLocalClipboardKey = null;
  remoteClipboardSeq = 0;
}

interface LocalClipboardSnapshot {
  key: string;
  text: string | null;
  imagePngBase64: string | null;
}

async function readLocalMobileClipboard(): Promise<LocalClipboardSnapshot | null> {
  // NSH returns "" / null for an empty clipboard. A denied read must never
  // establish a baseline or cause a pre-session item to be sent after granting.
  if (lifecycle() !== "active") return null;
  const text = await activeClipboardAdapter.readText();
  if (lifecycle() !== "active") return null;
  if (text && mobileClipboardLimits && text.length > mobileClipboardLimits.maxTextUnits) throw tooLargeForClipboard();
  if (text) return { key: "t:" + text, text, imagePngBase64: null };
  const b64 = await activeClipboardAdapter.readImagePngBase64?.();
  if (b64) checkClipboardImageSize(b64);
  return b64 ? { key: "i:" + b64, text: null, imagePngBase64: b64 } : null;
}

/** Mobile shell adapter. Never advance a revision before the OS has accepted it. */
export async function syncRemoteDesktopClipboardOnce(
  deviceId: string,
  sessionId: string,
): Promise<boolean> {
  return samplePhoneClipboard(deviceId, sessionId);
}

async function samplePhoneClipboard(
  deviceId: string,
  sessionId: string,
  explicitKey?: string,
): Promise<boolean> {
  if (clipboardInFlight) return clipboardInFlight;
  const operation = syncPhoneClipboard(deviceId, sessionId, explicitKey);
  clipboardInFlight = operation;
  try {
    return await operation;
  } finally {
    if (clipboardInFlight === operation) clipboardInFlight = null;
  }
}

async function syncPhoneClipboard(deviceId: string, sessionId: string, explicitKey?: string): Promise<boolean> {
  const generation = clipboardGeneration;
  const current = () => lifecycle() === "active" && generation === clipboardGeneration && remoteDesktopOpen() &&
    remoteDesktopSessionId() === sessionId && remoteDesktopTarget()?.deviceId === deviceId &&
    remoteDesktopClipboardSync() && !remoteDesktopViewOnly() && clipboardChangePending === null;
  if (!current()) return false;
  const control = async (intent: Record<string, unknown>) => {
    const response = await invokeCommand<ControlResponse>(
      "remote_desktop_control", { sessionId, control: intent },
      desktopRoute(deviceId),
    );
    if (!response?.ok || typeof response.clipboardSeq !== "number") throw new Error("clipboard_failed");
    return response;
  };
  try {
    const local = await readLocalMobileClipboard();
    if (!current()) return false;
    clipboardRetryAfter = 0;
    if (explicitKey && local?.key !== explicitKey) return false;
    if (!explicitKey && !clipboardInitialized && remoteDesktopTransportMode() === "glass_link") {
      const cursor = await control({ action: "clipboard_cursor" });
      if (!current()) return false;
      remoteClipboardSeq = cursor.clipboardSeq!;
      lastLocalClipboardKey = local?.key ?? null;
      clipboardInitialized = true;
      clipboardFailed = false;
      return true;
    }
    clipboardInitialized = true;
    // An initially empty Android read might hide an item from before attach.
    // The first readable value is only a baseline, never an implicit send.
    if (local && lastLocalClipboardKey === null && remoteDesktopTransportMode() === "glass_link") {
      lastLocalClipboardKey = local.key;
    }
    if (local && (explicitKey || local.key !== lastLocalClipboardKey)) {
      const sent = await control({ action: "set_clipboard", text: local.text, imagePngBase64: local.imagePngBase64 });
      if (!current()) return false;
      lastLocalClipboardKey = local.key;
      remoteClipboardSeq = sent.clipboardSeq!;
      acknowledgedClipboardSeq = remoteClipboardSeq;
    } else {
      const got = await control({ action: "get_clipboard", sinceSeq: remoteClipboardSeq });
      if (!current()) return false;
      if (got.notice === "clipboard_too_large") {
        // Consume just this revision, so polling a 4K screenshot neither
        // sends it again nor reuses the preceding paste receipt.
        remoteClipboardSeq = got.clipboardSeq!;
        acknowledgedClipboardSeq = null;
        pushToast(tr("remoteDesktop.error.clipboardTooLarge"), "info");
        return false;
      }
      if (got.clipboardChanged) {
        // A copy made during the round trip wins over an older host value.
        // Keep the cursor unchanged until the next poll publishes that copy.
        const latest = await readLocalMobileClipboard();
        if (!current()) return false;
        if (latest?.key !== local?.key) return false;
        const text = got.clipboardText;
        const image = got.clipboardImagePngBase64;
        const expected = typeof text === "string" ? (text ? "t:" + text : "") : image ? "i:" + image : null;
        if (expected !== null && expected !== (latest?.key ?? "")) {
          if (typeof text === "string") {
            await activeClipboardAdapter.writeText(text);
          } else if (image && activeClipboardAdapter.writeImagePngBase64) {
            await activeClipboardAdapter.writeImagePngBase64(image);
          } else {
            throw new Error("clipboard_image_unavailable");
          }
          if (!current()) return false;
          // NSH may resolve a write as "requested" even if Android refused
          // it. Confirm the value before consuming the peer's revision.
          const stored = await readLocalMobileClipboard();
          if (!current()) return false;
          if ((stored?.key ?? "") !== expected) throw new Error("clipboard_write_unconfirmed");
        }
        if (expected !== null) lastLocalClipboardKey = expected;
        acknowledgedClipboardSeq = expected ? got.clipboardSeq! : null;
      }
      remoteClipboardSeq = got.clipboardSeq!;
    }
    clipboardFailed = false;
    return true;
  } catch (error) {
    if (current() && (error as { code?: string })?.code === "ERR_NSH_QUOTA_EXCEEDED") {
      // Reading the same oversize OS image can take longer than one poll.
      // A new paste gesture still samples immediately.
      acknowledgedClipboardSeq = null;
      clipboardRetryAfter = Date.now() + 5000;
      if (!clipboardFailed) pushToast(tr("remoteDesktop.error.clipboardTooLarge"), "info");
      clipboardFailed = true;
      return false;
    }
    if (current() && (error as { code?: string })?.code === "ERR_ACCESS_DENIED") {
      stopClipboardSync();
      clipboardAccessDenied = true;
      remoteDesktopClipboardSync.set(false);
      pushToast(tr("remoteDesktop.error.clipboard"), "info");
      return false;
    }
    if (current() && !clipboardFailed) {
      clipboardFailed = true;
      pushToast(tr("remoteDesktop.error.clipboard"), "info");
    }
    return false;
  }
}

function startClipboardSync(deviceId: string, sessionId: string): void {
  stopClipboardSync();
  if (!remoteDesktopClipboardSync() || remoteDesktopViewOnly() || clipboardChangePending !== null) return;
  void syncRemoteDesktopClipboardOnce(deviceId, sessionId);
  clipboardTimer = setInterval(() => {
    if (!remoteDesktopOpen() || remoteDesktopSessionId() !== sessionId) {
      stopClipboardSync();
      return;
    }
    if (!pastePending && Date.now() >= clipboardRetryAfter) void syncRemoteDesktopClipboardOnce(deviceId, sessionId);
  }, 650);
}

function startStatsPolling(deviceId: string, sessionId: string): void {
  stopStatsPolling();
  statsTimer = setInterval(() => {
    if (!remoteDesktopOpen() || remoteDesktopSessionId() !== sessionId) {
      stopStatsPolling();
      return;
    }
    if (viewerConnection && viewerConnection !== backendConnection()) {
      failRemoteDesktopViewer("viewer_disconnected");
      return;
    }
    void invokeCommand<ControlResponse>(
      "remote_desktop_control",
      { sessionId, control: { action: "get_stats" } },
      desktopRoute(deviceId),
    )
      .then(res => {
        if (remoteDesktopSessionId() !== sessionId) return;
        if (res?.stats) {
          remoteDesktopStats.set(res.stats);
          remoteDesktopRouteTier.set(res.stats.routeTier);
          remoteDesktopCodec.set(res.stats.codec);
          remoteDesktopHostScreenLocked.set(Boolean(res.stats.secureDesktopActive));
        }
        // Once the media socket has supplied a layout it owns the list. A
        // delayed status poll can still describe the previous monitor.
        if (remoteDesktopActiveDisplay() === null && Array.isArray(res?.displays) && res.displays.length > 0) {
          remoteDesktopDisplays.set(res.displays);
        }
      })
      .catch(() => undefined);
  }, 4000);
}

export function currentMoonlightLanguage(): "zh-CN" | "en" {
  return currentLocale().startsWith("zh") ? "zh-CN" : "en";
}

export function currentStreamPreferences(): RemoteDesktopStreamPreferences {
  return {
    resolution: remoteDesktopResolution(),
    fps: remoteDesktopFps(),
    bitrateKbps: remoteDesktopBitrateKbps(),
    language: currentMoonlightLanguage(),
    dataTransport: remoteDesktopDataTransport(),
  };
}

/**
 * Rewrites the `stream.html` query parameters inside either `/api/session-login?token=...&redirect=...`
 * or a direct `/stream.html?...` URL so initial connects honor the user's chosen resolution,
 * frame rate, bitrate, transport, and UI language (while Moonlight-Web role defaults prefer HEVC).
 */
export function applyStreamPreferencesToViewerUrl(
  viewerUrl: string,
  prefs: RemoteDesktopStreamPreferences,
): string {
  try {
    const outer = new URL(viewerUrl);
    const transport = prefs.dataTransport ?? "auto";
    const applyParams = (params: URLSearchParams) => {
      const videoSize = prefs.resolution === "window" ? "native" : prefs.resolution;
      params.set("videoSize", videoSize);
      params.delete("videoSizeCustom.width");
      params.delete("videoSizeCustom.height");
      params.set("fps", String(prefs.fps));
      params.set("bitrate", String(prefs.bitrateKbps));
      params.set("dataTransport", transport);
      params.set("language", prefs.language);
    };

    const redirectRaw = outer.searchParams.get("redirect");
    if (redirectRaw) {
      const inner = new URL(redirectRaw, outer.origin);
      applyParams(inner.searchParams);
      outer.searchParams.set("redirect", `${inner.pathname}${inner.search}`);
      return outer.toString();
    }

    applyParams(outer.searchParams);
    return outer.toString();
  } catch {
    return viewerUrl;
  }
}

function reloadActiveStreamIfConnected(): void {
  const prefs = currentStreamPreferences();
  const url = remoteDesktopViewerUrl();
  if (remoteDesktopTransportMode() === "glass_link") {
    if (url) activeWebViewBridge?.sendViewerCommand?.(qualityCommand(prefs));
    return;
  }
  if (url) {
    const updated = applyStreamPreferencesToViewerUrl(url, prefs);
    if (activeWebViewBridge && remoteDesktopPhase() === "connected") {
      activeWebViewBridge.reloadStream(prefs);
    } else if (updated !== url) {
      remoteDesktopViewerUrl.set(updated);
    }
  }
}

export function setRemoteDesktopResolution(resolution: RemoteDesktopResolution): void {
  const same = remoteDesktopResolution() === resolution;
  remoteDesktopResolution.set(resolution);
  // Clicking "Fit window" again intentionally re-measures the current window dimensions.
  if (!same || resolution === "window") {
    reloadActiveStreamIfConnected();
  }
}

export function setRemoteDesktopFps(fps: RemoteDesktopFps): void {
  if (remoteDesktopFps() === fps) return;
  remoteDesktopFps.set(fps);
  reloadActiveStreamIfConnected();
}

export function setRemoteDesktopBitrateKbps(bitrateKbps: RemoteDesktopBitrateKbps): void {
  if (remoteDesktopBitrateKbps() === bitrateKbps) return;
  remoteDesktopBitrateKbps.set(bitrateKbps);
  reloadActiveStreamIfConnected();
}

export async function toggleRemoteDesktopClipboardSync(): Promise<void> {
  if (clipboardChangePending !== null || remoteDesktopViewOnly()) return;
  if (viewerConnection && viewerConnection !== backendConnection()) return failRemoteDesktopViewer("viewer_disconnected");
  const next = !remoteDesktopClipboardSync();
  const sessionId = remoteDesktopSessionId();
  const deviceId = remoteDesktopTarget()?.deviceId;
  if (!sessionId || !deviceId || !remoteDesktopOpen()) {
    clipboardAccessDenied = false;
    remoteDesktopClipboardSync.set(next);
    return;
  }
  clipboardChangePending = sessionId;
  stopClipboardSync();
  try {
    const result = await invokeCommand<ControlResponse>(
      "remote_desktop_control",
      { sessionId, control: { action: "set_clipboard_sync", enabled: next } },
      desktopRoute(deviceId),
    );
    if (!result?.ok) throw new Error("clipboard_toggle_failed");
    if (remoteDesktopSessionId() === sessionId) {
      clipboardAccessDenied = false;
      remoteDesktopClipboardSync.set(next);
    }
  } catch {
    if (remoteDesktopSessionId() === sessionId) pushToast(tr("remoteDesktop.error.clipboard"), "info");
  } finally {
    if (clipboardChangePending === sessionId) {
      clipboardChangePending = null;
      if (remoteDesktopSessionId() === sessionId && activeMobileTunnel !== null && remoteDesktopPhase() === "connected") {
        startClipboardSync(deviceId, sessionId);
      }
    }
  }
}

export function setRemoteDesktopMouseMode(mode: RemoteDesktopMouseMode): void {
  remoteDesktopMouseMode.set(mode);
  activeWebViewBridge?.setMouseMode(mode);
}

export function setRemoteDesktopTouchMode(mode: RemoteDesktopTouchMode): void {
  if (mode === "tablet" && !remoteDesktopNativeTouch()) return;
  remoteDesktopTouchMode.set(mode);
  activeWebViewBridge?.setTouchMode?.(mode);
}

export function openRemoteDesktopKeyboard(): void {
  activeWebViewBridge?.openKeyboard?.();
}

export function toggleRemoteDesktopStats(): void {
  const next = !remoteDesktopShowStats();
  remoteDesktopShowStats.set(next);
  activeWebViewBridge?.setShowStats(next);
}

export function lockRemoteDesktopMouse(): void {
  activeWebViewBridge?.lockMouse();
}

export function sendRemoteDesktopShortcut(shortcut: RemoteDesktopShortcutId): void {
  takePhoneSelection();
  if (shortcut === "paste" && remoteDesktopTransportMode() === "glass_link" &&
      activeMobileTunnel && remoteDesktopClipboardSync()) {
    // Only the native "Send and paste" menu may opt in to sending an
    // unchanged, pre-session clipboard item. Never accept this via WebView.
    const bridge = activeWebViewBridge;
    if (!bridge?.sendViewerCommand || remoteDesktopPhase() !== "connected" ||
        remoteDesktopViewOnly() || lifecycle() !== "active" || clipboardChangePending !== null) return;
    phoneSelection = {
      bridge,
      key: readLocalMobileClipboard().then(value => value?.key ?? null, () => null),
      timeout: setTimeout(takePhoneSelection, 1000),
    };
    // Dispatch synchronously. This arms the viewer's click, key and blur
    // cancellation before any queued OS read or network write completes.
  }
  activeWebViewBridge?.sendShortcut(shortcut);
}

/** Explicit, one-shot action. A normal disconnect or a lost connection never sends this. */
export async function lockAndDisconnect(sessionId: string): Promise<void> {
  const target = remoteDesktopTarget();
  if (!sessionId || sessionId !== remoteDesktopSessionId() || !target?.deviceId ||
      !remoteDesktopCanLock() || remoteDesktopLocking()) return;
  if (viewerConnection && viewerConnection !== backendConnection()) return failRemoteDesktopViewer("viewer_disconnected");
  remoteDesktopLocking.set(true);
  releaseRemoteDesktopInput();
  try {
    const result = await invokeCommand<ControlResponse>(
      "remote_desktop_control", { sessionId, control: { action: "lock_and_disconnect" } },
      desktopRoute(target.deviceId),
    );
    if (sessionId !== remoteDesktopSessionId()) return;
    if (!result?.ok) throw new Error(result?.notice || "lock_not_confirmed");
    await closeRemoteDesktop();
  } catch (error) {
    if (sessionId === remoteDesktopSessionId()) pushToast(formatRemoteDesktopError(error), "error");
  } finally {
    if (sessionId === remoteDesktopSessionId()) remoteDesktopLocking.set(false);
  }
}

/** Sends an explicit unlock request to the controlled host during an active session. */
export async function unlockRemoteDesktop(): Promise<void> {
  const sessionId = remoteDesktopSessionId();
  const target = remoteDesktopTarget();
  if (!sessionId || !target?.deviceId || remoteDesktopUnlocking() || remoteDesktopViewOnly()) return;
  if (viewerConnection && viewerConnection !== backendConnection()) return failRemoteDesktopViewer("viewer_disconnected");
  remoteDesktopUnlocking.set(true);
  try {
    const res = await invokeCommand<ControlResponse>(
      "remote_desktop_control",
      { sessionId, control: { action: "unlock" } },
      desktopRoute(target.deviceId),
    );
    if (remoteDesktopSessionId() !== sessionId) return;
    if (!res?.ok) throw new Error(res?.notice || "unlock_failed");
    remoteDesktopHostScreenLocked.set(false);
    pushToast(
      res.notice === "already_unlocked"
        ? tr("remoteDesktop.alreadyUnlockedToast")
        : tr("remoteDesktop.unlockedToast"),
      "success",
    );
  } catch (error) {
    if (remoteDesktopSessionId() === sessionId) pushToast(formatRemoteDesktopError(error), "error");
  } finally {
    if (remoteDesktopSessionId() === sessionId) remoteDesktopUnlocking.set(false);
  }
}

let unlockSource: ReturnType<typeof backendConnection> | null = null;
let unlockRead = 0;

function normalizeUnlockStatus(value: RemoteDesktopUnlockStatus): RemoteDesktopUnlockStatus {
  if (typeof value?.enabled !== "boolean") throw new Error("unlock_status_unavailable");
  return {
    enabled: value.enabled,
    hasPassword: value.hasPassword === true,
    supported: value.supported !== false,
    helperReady: value.helperReady === true,
    setupReason: typeof value.setupReason === "string" ? value.setupReason : null,
    username: typeof value.username === "string" ? value.username : "",
    platform: typeof value.platform === "string" ? value.platform : platform.os,
    screenLocked: value.screenLocked === true,
  };
}

/** A failed or out-of-order read cannot leave an old account's toggle active. */
export async function loadRemoteDesktopUnlockStatus(): Promise<void> {
  const connection = backendConnection();
  if (remoteDesktopUnlockSaving() && connection === unlockSource) return;
  const read = ++unlockRead;
  unlockSource = null;
  remoteDesktopUnlockStatus.set(null);
  remoteDesktopUnlockLoaded.set(false);
  if (!localDesktopSettingsAvailable()) return;
  try {
    const status = normalizeUnlockStatus(await invokeLocalUnlock<RemoteDesktopUnlockStatus>(connection));
    if (read !== unlockRead || !localDesktopSettingsAvailable() || connection !== backendConnection()) return;
    unlockSource = connection;
    remoteDesktopUnlockStatus.set(status);
  } catch {
    // A loaded null status offers a passive retry instead of a password field.
  } finally {
    if (read === unlockRead) remoteDesktopUnlockLoaded.set(true);
  }
}

/** Updates local-only "Allow unlocking this device" settings (encrypts locally or wipes on disable). */
export async function saveRemoteDesktopUnlock(input: {
  enabled: boolean;
  password?: string;
  username?: string;
}): Promise<RemoteDesktopUnlockStatus> {
  const connection = backendConnection();
  if (!localDesktopSettingsAvailable() || (input.enabled && remoteDesktopUnlockStatus()?.supported === false)) {
    throw new Error("unlock_unsupported_platform");
  }
  if (connection !== unlockSource || remoteDesktopUnlockSaving()) throw new Error("unlock_status_unavailable");
  const read = unlockRead;
  remoteDesktopUnlockSaving.set(true);
  try {
    const next = normalizeUnlockStatus(await invokeLocalUnlock<RemoteDesktopUnlockStatus>(connection, {
      enabled: input.enabled,
      password: input.password ?? null,
      username: input.username ?? null,
    }));
    if (read !== unlockRead || !localDesktopSettingsAvailable() || connection !== backendConnection()) {
      throw new Error("unlock_status_unavailable");
    }
    remoteDesktopUnlockStatus.set(next);
    return next;
  } catch (error) {
    // Never render a transport's echoed request in a password dialog or toast.
    if (!input.password) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const code = message.match(/^(unlock_[a-z_]+)(?::|$)/)?.[1];
    throw new Error(code && !input.password.includes(code) ? code : "unlock_auth_failed");
  } finally {
    remoteDesktopUnlockSaving.set(false);
  }
}

function inputUnavailable(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  return /\b(input_permission_required|input_unavailable)\b/.test(raw);
}

/** Human-readable error mapping for explicit host refusal, sidecar, unlock, and permission codes. */
export function formatRemoteDesktopError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  if (raw.includes("view_only_unsupported") || raw.includes("unknown variant `glass_link`")) {
    return tr("remoteDesktop.error.viewOnlyUnsupported");
  }
  if (raw.includes("stream_pipewire_missing")) return tr("remoteDesktop.error.pipewire");
  if (raw.includes("stream_slots_busy")) return tr("remoteDesktop.error.sessionsBusy");
  if (raw.includes("screen_share_consent")) return tr("devices.screenAccessPortal");
  if (/\b(stream_start_failed|stream_process_exited|stream_pipe_failed|stream_start_timeout|stream_probe_failed|stream_probe_timeout)\b/.test(raw)) {
    return tr("remoteDesktop.error.streamStart");
  }
  if (raw.includes("stream_not_installed") || raw.includes("stream_viewer_missing") ||
      raw.includes("unsupported_protocol")) {
    return tr("remoteDesktop.error.streamMissing");
  }
  if (raw.includes("permission_request_unsupported")) {
    return tr("devices.screenAccessUnavailable");
  }
  if (raw.includes("screen_recording_required")) return tr("remoteDesktop.error.screenRecordingPermission");
  if (inputUnavailable(raw)) return tr("remoteDesktop.error.inputPermission");
  if (raw.includes("screen_share_denied")) return tr("remoteDesktop.error.shareDenied");
  if (raw.includes("screen_share_timeout")) return tr("remoteDesktop.error.shareTimeout");
  if (raw.includes("display_unavailable")) return tr("remoteDesktop.displayLost");
  if (raw.includes("screen_capture_failed")) return tr("remoteDesktop.error.capture");
  if (raw.includes("no_first_frame") || raw.includes("decoder_unavailable")) {
    return tr("remoteDesktop.error.noPicture");
  }
  if (raw.includes("viewer_disconnected") || raw.includes("link_unavailable") || raw.includes("viewer_load_failed")) {
    return tr("remoteDesktop.error.connection");
  }
  if (raw.includes("unlock_status_unavailable")) return tr("devices.remoteUnlockStatusUnavailable");
  if (raw.includes("unlock_not_confirmed") || raw.includes("lock_session_changed") || raw.includes("desktop_account_changed")) return tr("remoteDesktop.error.sessionUnavailable");
  if (raw.includes("lock_session_busy")) return tr("remoteDesktop.error.lockBusy");
  if (/\b(lock_unsupported|lock_failed|lock_not_confirmed)\b/.test(raw)) return tr("remoteDesktop.error.lockFailed");
  if (raw.includes("unlock_invalid_username")) return tr("remoteDesktop.error.unlockWrongAccount");
  if (raw.includes("unlock_credential_unreadable")) return tr("remoteDesktop.error.unlockCredentialUnreadable");
  if (raw.includes("unlock_reconfirmation_required")) return tr("remoteDesktop.error.unlockReconfirm");
  if (raw.includes("remote_control_disabled")) return tr("remoteDesktop.error.controlDisabled");
  if (raw.includes("sunshine_not_installed")) return tr("remoteDesktop.error.sunshineNotInstalled");
  if (raw.includes("moonlight_web_not_installed")) {
    return tr("remoteDesktop.error.moonlightNotInstalled");
  }
  if (raw.includes("mobile_unsupported") || raw.includes("unsupported_controller")) {
    return tr("remoteDesktop.error.desktopControllerRequired");
  }
  if (raw.includes("unlock_password_required")) {
    return tr("remoteDesktop.error.unlockPasswordRequired");
  }
  if (raw.includes("unlock_invalid_password")) {
    return tr("remoteDesktop.error.unlockInvalidPassword");
  }
  if (raw.includes("unlock_macos_service_required")) {
    return tr("remoteDesktop.error.unlockMacosService");
  }
  if (raw.includes("unlock_macos_accessibility_required")) {
    return tr("remoteDesktop.error.unlockMacosAccessibility");
  }
  if (raw.includes("unlock_macos_screen_sharing_required")) {
    return tr("remoteDesktop.error.unlockMacosScreenSharing");
  }
  if (raw.includes("unlock_windows_install_failed")) {
    const idx = raw.indexOf("unlock_windows_install_failed:");
    const detail = idx >= 0 ? raw.slice(idx + "unlock_windows_install_failed:".length).trim() : "";
    return detail
      ? tr("remoteDesktop.error.unlockWindowsInstallFailed", { detail })
      : tr("remoteDesktop.error.unlockWindowsSetup");
  }
  if (raw.includes("unlock_windows_setup_required")) {
    return tr("remoteDesktop.error.unlockWindowsSetup");
  }
  if (raw.includes("unlock_linux_loginctl_required")) {
    return tr("remoteDesktop.error.unlockLinuxLoginctl");
  }
  if (raw.includes("unlock_auth_failed")) {
    return tr("remoteDesktop.error.unlockAuthFailed");
  }
  if (raw.includes("unlock_still_locked")) {
    return tr("remoteDesktop.error.unlockStillLocked");
  }
  if (raw.includes("unlock_disabled")) {
    return tr("remoteDesktop.error.unlockDisabled");
  }
  if (raw.includes("unlock_unsupported_platform")) {
    return tr("remoteDesktop.error.unlockUnsupported");
  }
  if (raw.includes("macos_screen_recording_permission_required")) {
    return tr("remoteDesktop.error.screenRecordingPermission");
  }
  if (raw.includes("macos_accessibility_permission_required")) {
    return tr("remoteDesktop.error.accessibilityPermission");
  }
  if (raw.includes("windows_secure_desktop_active")) {
    return tr("remoteDesktop.error.secureDesktop");
  }
  if (raw.includes("linux_headless_no_display")) {
    return tr("remoteDesktop.error.headlessNoDisplay");
  }
  return localizeHostError(error);
}

function resolutionDimensions(res: RemoteDesktopResolution): [number, number] {
  switch (res) {
    case "window":
      return [0, 0];
    case "720p":
      return [1280, 720];
    case "1440p":
      return [2560, 1440];
    case "4k":
      return [3840, 2160];
    default:
      return [1920, 1080];
  }
}

function qualityCommand(prefs: RemoteDesktopStreamPreferences): ViewerCommand {
  const [maxWidth, maxHeight] = resolutionDimensions(prefs.resolution);
  return { type: "quality", maxWidth, maxHeight, targetFps: prefs.fps, bitrateKbps: prefs.bitrateKbps };
}

function defaultSessionConfig() {
  const [maxWidth, maxHeight] = resolutionDimensions(remoteDesktopResolution());
  return {
    displayId: null,
    maxWidth,
    maxHeight,
    targetFps: remoteDesktopFps(),
    bitrateKbps: remoteDesktopBitrateKbps(),
    codec: "hevc" as RemoteDesktopCodec,
    chroma444: false,
    enableAudio: true,
    enableClipboard: !remoteDesktopViewOnly() && remoteDesktopClipboardSync(),
    viewOnly: remoteDesktopViewOnly(),
    privacyScreen: false,
    virtualDisplay: false,
    transportMode: (remoteDesktopViewOnly() ? "glass_link" : "sunshine_moonlight") as RemoteDesktopTransportMode,
    swapCmdCtrl: true,
  };
}

function waitForPicture(sessionId: string, reconnecting: boolean): void {
  if (firstFrameTimer !== null) clearTimeout(firstFrameTimer);
  remoteDesktopReconnecting.set(reconnecting);
  remoteDesktopPhase.set("connecting");
  firstFrameTimer = setTimeout(() => {
    if (remoteDesktopSessionId() === sessionId && remoteDesktopPhase() === "connecting") {
      failRemoteDesktopViewer(reconnecting ? "viewer_disconnected" : "no_first_frame");
    }
  }, reconnecting ? 30000 : 50000);
}

function mountViewer(deviceId: string, sessionId: string, url: string): void {
  startStatsPolling(deviceId, sessionId);
  if (remoteDesktopTransportMode() === "glass_link") {
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/#[\da-f]{64}$/i.test(url)) {
      throw new Error("unsupported_protocol");
    }
    waitForPicture(sessionId, false);
    remoteDesktopViewerUrl.set(url);
  } else {
    remoteDesktopViewerUrl.set(applyStreamPreferencesToViewerUrl(url, currentStreamPreferences()));
    remoteDesktopPhase.set("connected");
  }
}

export function failRemoteDesktopViewer(error: unknown): void {
  if (!remoteDesktopOpen() || remoteDesktopPhase() === "error") return;
  remoteDesktopInputUnavailable.set(inputUnavailable(error));
  void closeRemoteDesktop({ keepWindow: true, error: formatRemoteDesktopError(error) });
}

export function releaseRemoteDesktopInput(): void {
  takePhoneSelection();
  if (remoteDesktopTransportMode() === "glass_link") {
    activeWebViewBridge?.sendViewerCommand?.({ type: "release" });
  }
}

export function toggleRemoteDesktopAudio(): void {
  remoteDesktopAudio.set(!remoteDesktopAudio());
  activeWebViewBridge?.sendViewerCommand?.({ type: "audio", enabled: remoteDesktopAudio() });
}

export function switchRemoteDesktopDisplay(id: string): void {
  if (!remoteDesktopDisplays().some(display => display.id === id)) return;
  activeWebViewBridge?.sendViewerCommand?.({ type: "display", id: Number(id) });
}

export function switchRemoteDesktopAccess(): void {
  const target = remoteDesktopTarget();
  if (target) void openRemoteDesktop(target.deviceId, target.deviceName, {
    forceReconnect: true, viewOnly: !remoteDesktopViewOnly(),
  });
}

// The viewer asks only for a yes/no receipt. Resolve device/session from our
// own connection, never from page-supplied data. No clipboard payload enters
// the WebView, including when the controller is a phone.
async function prepareViewerPaste(id: number, sessionId: string): Promise<void> {
  const selection = takePhoneSelection();
  const bridge = activeWebViewBridge;
  const generation = clipboardGeneration;
  const viewerId = remoteDesktopViewerId();
  const deviceId = remoteDesktopTarget()?.deviceId;
  const tunnel = activeMobileTunnel;
  const expires = Date.now() + 6000;
  const current = () => generation === clipboardGeneration && remoteDesktopSessionId() === sessionId &&
    activeWebViewBridge === bridge && remoteDesktopPhase() === "connected" && !remoteDesktopReconnecting() &&
    activeMobileTunnel === tunnel && (!tunnel || lifecycle() === "active") &&
    !remoteDesktopViewOnly() && clipboardChangePending === null;
  if (!bridge?.sendViewerCommand || !deviceId || !current()) return;
  const request = pastePending = {};
  let ok = false;
  try {
    if (!remoteDesktopClipboardSync()) {
      // Ordinary paste of the host's own selection, with no controller read.
      ok = !clipboardAccessDenied;
    } else if (viewerId && viewerConnection) {
      ok = await invokeLocalViewer<boolean>(viewerConnection, "remote_desktop_local_prepare_paste", { viewerId });
    } else if (tunnel && controllerPort()?.remoteDesktopTunnel === tunnel.owner) {
      const selected = selection?.bridge === bridge ? await selection.key : null;
      if (selection && !selected) return;
      // The previous poll might have sampled the clipboard *before* copy.
      // Join it, then sample again before allowing the input key through.
      if (clipboardInFlight) await clipboardInFlight;
      if (current() && pastePending === request && (selected || clipboardInitialized) &&
          remoteDesktopClipboardSync() && Date.now() < expires) {
        const sampled = await samplePhoneClipboard(deviceId, sessionId, selected ?? undefined);
        if (sampled && current() && pastePending === request && acknowledgedClipboardSeq === remoteClipboardSeq) {
          // The phone may have copied again, left the foreground, or lost
          // permission while the host was applying the change.
          const latest = await readLocalMobileClipboard();
          ok = !!latest && lifecycle() === "active" && latest.key === lastLocalClipboardKey;
        }
      }
    }
  } catch {
    ok = false;
  } finally {
    if (pastePending === request) {
      pastePending = null;
      if (activeWebViewBridge === bridge && remoteDesktopSessionId() === sessionId) {
        const ready = ok === true && current() && Date.now() < expires;
        bridge.sendViewerCommand({ type: "pasteReady", id, ok: ready });
      }
    }
  }
}

// Only a matching loopback document may update the presentation. Commands,
// file names and navigation targets supplied by viewer content are ignored.
export function receiveRemoteDesktopViewerEvent(data: string): void {
  const session = remoteDesktopSessionId();
  if (!session || remoteDesktopTransportMode() !== "glass_link" || data.length > 16384) return;
  let event: {
    port: string; type: string; id?: number; code?: string; codec?: RemoteDesktopCodec; platform?: string;
    width?: number; height?: number; active?: number; visible?: boolean; missing?: boolean;
    nativeTouch?: boolean; viewOnly?: boolean;
    displays?: { id: number; width: number; height: number; x: number; y: number; primary: boolean; scale: number }[];
  };
  try { event = JSON.parse(data); } catch { return; }
  if (!event || !/^\d+$/.test(event.port) ||
      !remoteDesktopViewerUrl()?.startsWith("http://127.0.0.1:" + event.port + "/")) return;
  switch (event.type) {
    case "keyboardLauncher":
      if (typeof event.visible === "boolean") {
        remoteDesktopViewerKeyboardVisible.set(event.visible && !remoteDesktopViewOnly());
      }
      break;
    case "preparePaste":
      if (typeof event.id === "number" && Number.isSafeInteger(event.id) && event.id > 0) {
        void prepareViewerPaste(event.id, session);
      }
      break;
    case "ready": {
      remoteDesktopPlatform.set(event.platform ?? "");
      remoteDesktopNativeTouch.set(event.platform === "windows" && event.nativeTouch === true &&
        event.viewOnly === false && !remoteDesktopViewOnly());
      if (!remoteDesktopNativeTouch() && remoteDesktopTouchMode() === "tablet") {
        remoteDesktopTouchMode.set("pointAndDrag");
        pushToast(tr("remoteDesktop.error.touchUnavailable"), "info");
      }
      const post = activeWebViewBridge?.sendViewerCommand;
      post?.({ type: "pasteBarrier", enabled: !remoteDesktopViewOnly() });
      post?.({ type: "touch", mode: remoteDesktopTouchMode() });
      post?.({ type: "mouse", mode: remoteDesktopMouseMode() });
      post?.({ type: "stats", enabled: remoteDesktopShowStats() });
      post?.({ type: "audio", enabled: remoteDesktopAudio() });
      post?.(qualityCommand(currentStreamPreferences()));
      break;
    }
    case "layout":
      if (!Number.isInteger(event.active) || !Array.isArray(event.displays) || !event.displays.every(d =>
          d && Number.isInteger(d.id) && Number.isInteger(d.width) && Number.isInteger(d.height))) return;
      remoteDesktopDisplays.set(event.displays.map(d => ({
        id: String(d.id), name: d.width + " × " + d.height, width: d.width, height: d.height,
        originX: d.x, originY: d.y, isPrimary: d.primary, scaleFactor: d.scale,
        refreshHz: 0, isVirtual: false,
      })));
      remoteDesktopActiveDisplay.set(String(event.active));
      if (event.missing === true || !event.displays.some(d => d.id === event.active)) {
        if (firstFrameTimer !== null) clearTimeout(firstFrameTimer);
        firstFrameTimer = null;
        remoteDesktopReconnecting.set(false);
        remoteDesktopPhase.set("select_display");
      } else if (remoteDesktopPhase() === "select_display") {
        waitForPicture(session, false);
      }
      break;
    case "frame": {
      if (remoteDesktopPhase() === "select_display" || !(Number(event.width) > 0 && Number(event.height) > 0)) return;
      if (firstFrameTimer !== null) clearTimeout(firstFrameTimer);
      firstFrameTimer = null;
      remoteDesktopReconnecting.set(false);
      remoteDesktopPhase.set("connected");
      if (event.codec && ["h264", "hevc", "jpeg"].includes(event.codec)) remoteDesktopCodec.set(event.codec);
      const device = remoteDesktopTarget()?.deviceId;
      if (device && activeMobileTunnel !== null && clipboardTimer === null && !remoteDesktopViewOnly()) {
        startClipboardSync(device, session);
      }
      break;
    }
    case "reconnecting":
      if (!remoteDesktopReconnecting()) {
        stopClipboardSync();
        waitForPicture(session, true);
      }
      break;
    case "notice":
      if (event.code === "native_touch_unavailable" && remoteDesktopNativeTouch()) {
        remoteDesktopNativeTouch.set(false);
        setRemoteDesktopTouchMode("pointAndDrag");
        pushToast(tr("remoteDesktop.error.touchUnavailable"), "info");
      }
      if (event.code === "clipboard_not_ready") pushToast(tr("remoteDesktop.error.pastePending"), "info");
      if (event.code === "shortcut_layout_unavailable") pushToast(tr("remoteDesktop.error.shortcutLayout"), "info");
      if (event.code === "input_text_unavailable") pushToast(tr("remoteDesktop.error.textInputUnavailable"), "info");
      if (event.code === "pointer_lock_unavailable") pushToast(tr("remoteDesktop.error.pointerLock"), "info");
      if (event.code === "audio_unavailable" || event.code === "opus_failed") {
        remoteDesktopAudio.set(false);
        pushToast(tr("remoteDesktop.error.audio"), "info");
      }
      if (event.code === "decoder_fallback") pushToast(tr("remoteDesktop.decoderFallback"), "info");
      break;
    case "error":
      failRemoteDesktopViewer(event.code && /^[a-z_]{1,48}$/.test(event.code) ? event.code : "viewer_disconnected");
      break;
  }
}

function formatWindowTitle(deviceName: string): string {
  const clean = deviceName.trim();
  return clean ? `${clean} · ${tr("device.remoteDesktop")}` : tr("device.remoteDesktop");
}

/** Both control and view-only need a local viewer or a controller-owned Link tunnel. */
export function canOpenRemoteDesktop(): boolean {
  return localDesktopSettingsAvailable() || Boolean(controllerPort()?.remoteDesktopTunnel);
}

/** Resolve a single-device phone menu before the active entry can change. */
export function remoteDesktopDeviceId(deviceId: string): string {
  if (!controllerPort() || deviceId !== "local") return deviceId;
  return (fleetActive() ? entryDeviceId() : backendConnection().deviceId) || "";
}

/** Opens a live Remote Desktop session to `deviceId` (or reconnects when `forceReconnect` is set). */
export async function openRemoteDesktop(
  deviceId: string,
  deviceName: string,
  options?: { forceReconnect?: boolean; viewOnly?: boolean },
): Promise<void> {
  if (!deviceId) return;
  // A menu can outlive the connection that offered it. Never show a retry
  // window or start capture on a host when this client cannot open the viewer.
  if (!canOpenRemoteDesktop()) {
    pushToast(tr("remoteDesktop.error.desktopControllerRequired"), "info");
    return;
  }
  // Capture the phone's entry before waiting for a previous viewer to close.
  // Its fleet entry and selected workspace can both change during that wait.
  const port = controllerPort();
  const connection = backendConnection();
  deviceId = remoteDesktopDeviceId(deviceId);
  const currentTarget = remoteDesktopTarget();
  // Retry and access-mode changes preserve the original routing constraint
  // even if discovery has since fallen back to a single-device host.
  const requireFleet = fleetActive() || (remoteDesktopOpen() &&
    currentTarget?.deviceId === deviceId && currentTarget.requireFleet);
  const phase = remoteDesktopPhase();
  if (
    !options?.forceReconnect &&
    // An explicit view-only request must never just focus a controlling session.
    (!options?.viewOnly || remoteDesktopViewOnly()) &&
    remoteDesktopOpen() &&
    currentTarget?.deviceId === deviceId &&
    (phase === "connecting" || phase === "select_display" || phase === "connected")
  ) {
    remoteDesktopWindowHost()?.focus();
    return;
  }
  const viewOnly = options?.viewOnly ?? (Boolean(options?.forceReconnect) &&
    currentTarget?.deviceId === deviceId && remoteDesktopViewOnly());
  if (remoteDesktopOpen()) void closeRemoteDesktop({ keepWindow: true });
  const seq = ++openSeq;
  remoteDesktopViewOnly.set(viewOnly);
  remoteDesktopViewerKeyboardVisible.set(false);
  remoteDesktopPlatform.set("");
  remoteDesktopReconnecting.set(false);
  remoteDesktopActiveDisplay.set(null);
  remoteDesktopDisplays.set([]);
  remoteDesktopEverOpened.set(true);
  remoteDesktopTarget.set({ deviceId, deviceName, requireFleet });
  remoteDesktopOpen.set(true);
  remoteDesktopPhase.set("connecting");
  remoteDesktopError.set(null);
  remoteDesktopInputUnavailable.set(false);
  remoteDesktopViewerUrl.set(null);
  remoteDesktopStats.set(null);
  remoteDesktopRouteTier.set("unknown");
  remoteDesktopHostAllowUnlock.set(false);
  remoteDesktopHostScreenLocked.set(false);
  remoteDesktopWindowHost()?.open(formatWindowTitle(deviceName));

  // Wait for any in-flight teardown from a prior disconnect so the host releases Link
  // virtual ports cleanly before we open the new session.
  if (pendingClosePromise) {
    await pendingClosePromise.catch(() => undefined);
    if (seq !== openSeq) return;
  }

  try {
    if (port !== controllerPort()) throw new Error("unreachable");
    if (port) {
      if (!port.remoteDesktopTunnel) {
        // Browser controllers cannot open raw EasyTier TCP tunnels directly.
        throw new Error("unsupported_controller");
      }

      if (!deviceId || deviceId === "local") {
        throw new Error("unreachable");
      }
      const route = desktopRoute(deviceId, requireFleet);
      const isCurrent = () => seq === openSeq && port === controllerPort();
      const mobileName =
        platform.name === "harmonyos"
          ? "HarmonyOS"
          : platform.os === "ios"
            ? "iOS"
            : platform.os === "android"
              ? "Android"
              : "Mobile";
      const opened = await invokeCommand<RemoteOpenResponse>(
        "remote_desktop_open",
        {
          controllerName: mobileName,
          controllerDeviceId: controllerAccount()?.deviceId ?? null,
          hostViewer: true,
          offerGlassLink: true,
          config: defaultSessionConfig(),
        },
        { ...route, isCurrent },
      );

      if (!isCurrent()) {
        if (opened.sessionId) void invokeCommand(
          "remote_desktop_close", { sessionId: opened.sessionId, reason: "cancelled" }, route,
        ).catch(() => undefined);
        if (seq === openSeq) throw new Error("unreachable");
        return;
      }
      const glass = opened.transportMode === "glass_link";
      if (!opened.sessionId || !opened.hostViewerPort || !opened.hostViewerPath ||
          (glass && (!opened.capabilities?.supportsGlassLink || !/^\/#[a-fA-F\d]{64}$/.test(opened.hostViewerPath))) ||
          (viewOnly && !glass)) {
        void invokeCommand(
          "remote_desktop_close",
          { sessionId: opened.sessionId, reason: "host_viewer_unavailable" },
          route,
        ).catch(() => undefined);
        if (viewOnly && !glass) throw new Error("view_only_unsupported");
        throw new Error(glass ? "unsupported_protocol" : "moonlight_web_not_installed");
      }

      const files = glass && !viewOnly && opened.capabilities?.supportsFileTransfer
        ? port.remoteDesktopTunnel.files : undefined;
      const tunnel = await port.remoteDesktopTunnel.open(deviceId, opened.hostViewerPort, files ? opened.sessionId : undefined).catch(error => {
        void invokeCommand(
          "remote_desktop_close",
          { sessionId: opened.sessionId, reason: "tunnel_failed" },
          route,
        ).catch(() => undefined);
        throw error;
      });
      if (!isCurrent()) {
        void port.remoteDesktopTunnel.close(tunnel.tunnelId);
        void invokeCommand(
          "remote_desktop_close",
          { sessionId: opened.sessionId, reason: "cancelled" },
          route,
        ).catch(() => undefined);
        if (seq === openSeq) throw new Error("unreachable");
        return;
      }

      mobileClipboardLimits = opened.capabilities?.mobileClipboardLimits ?? null;
      activeMobileTunnel = { id: tunnel.tunnelId, owner: port.remoteDesktopTunnel };
      if (files) {
        bindDesktopFiles({ sessionId: opened.sessionId, tunnelId: tunnel.tunnelId, files });
      }
      remoteDesktopDataTransport.set("websocket");
      remoteDesktopViewerId.set(null);
      remoteDesktopSessionId.set(opened.sessionId);
      remoteDesktopTransportMode.set(opened.transportMode);
      remoteDesktopRouteTier.set(opened.routeTier);
      remoteDesktopCodec.set(opened.codec);
      remoteDesktopDisplays.set(opened.displays ?? []);
      remoteDesktopHostAllowUnlock.set(Boolean(opened.capabilities?.allowUnlockDevice));
      lockSupported.set(opened.capabilities?.supportsLockAndDisconnect === true);
      remoteDesktopHostScreenLocked.set(Boolean(opened.capabilities?.screenLocked));
      const baseUrl = `http://127.0.0.1:${tunnel.localPort}${opened.hostViewerPath}`;
      mountViewer(deviceId, opened.sessionId, baseUrl);
      if (!glass) startClipboardSync(deviceId, opened.sessionId);

      if (opened.unlockedAutomatically) {
        pushToast(tr("remoteDesktop.unlockedAutomatically"), "success");
      } else if (opened.capabilities?.screenLocked && !opened.capabilities?.allowUnlockDevice) {
        pushToast(tr("remoteDesktop.lockedHint"), "info");
      }
      return;
    }

    const res = await invokeLocalViewer<LocalViewerOpenResponse>(
      connection, "remote_desktop_local_viewer_open",
      {
        targetDeviceId: deviceId,
        targetDeviceName: deviceName,
        offerGlassLink: true,
        config: defaultSessionConfig(),
      },
    );
    if (seq !== openSeq || connection !== backendConnection() || port !== controllerPort()) {
      void invokeLocalViewer(connection, "remote_desktop_local_viewer_close", { viewerId: res.viewerId }).catch(() => undefined);
      if (seq === openSeq) throw new Error("viewer_disconnected");
      return;
    }
    if (viewOnly && res.transportMode !== "glass_link") {
      void invokeLocalViewer(connection, "remote_desktop_local_viewer_close", { viewerId: res.viewerId }).catch(() => undefined);
      throw new Error("view_only_unsupported");
    }
    remoteDesktopDataTransport.set(res.transportMode === "glass_link" ? "websocket" : "auto");
    viewerConnection = connection;
    remoteDesktopViewerId.set(res.viewerId);
    if (res.transportMode === "glass_link" && res.supportsFileTransfer && !viewOnly) {
      bindDesktopFiles({ viewerId: res.viewerId }, connection);
    }
    remoteDesktopSessionId.set(res.sessionId);
    remoteDesktopTransportMode.set(res.transportMode);
    remoteDesktopRouteTier.set(res.routeTier);
    remoteDesktopCodec.set(res.codec);
    remoteDesktopDisplays.set(res.displays ?? []);
    remoteDesktopHostAllowUnlock.set(Boolean(res.allowUnlockDevice));
    lockSupported.set(res.supportsLockAndDisconnect === true);
    mountViewer(deviceId, res.sessionId, res.viewerUrl);
    // Desktop controllers stream text, images, and files directly in Rust over the Link TCP
    // clipboard channel (`clipboardChannelConnected === true`).
    if (res.unlockedAutomatically) {
      pushToast(tr("remoteDesktop.unlockedAutomatically"), "success");
    }
  } catch (error) {
    if (seq !== openSeq) return;
    failRemoteDesktopViewer(error);
  }
}

export async function closeRemoteDesktop(options?: { keepWindow?: boolean; error?: string }): Promise<void> {
  openSeq++;
  bindDesktopFiles(null);
  const connection = viewerConnection;
  viewerConnection = null;
  stopStatsPolling();
  stopClipboardSync();
  clipboardChangePending = null;
  const viewerId = remoteDesktopViewerId();
  const sessionId = remoteDesktopSessionId();
  const target = remoteDesktopTarget();
  const tunnel = activeMobileTunnel;
  activeMobileTunnel = null;
  mobileClipboardLimits = null;

  if (remoteDesktopTransportMode() === "glass_link") {
    activeWebViewBridge?.sendViewerCommand?.({ type: "close" });
  }
  remoteDesktopReconnecting.set(false);
  remoteDesktopOpen.set(Boolean(options?.error));
  remoteDesktopPhase.set(options?.error ? "error" : "idle");
  remoteDesktopError.set(options?.error ?? null);
  if (!options?.error) remoteDesktopInputUnavailable.set(false);
  remoteDesktopViewerUrl.set(null);
  remoteDesktopViewerKeyboardVisible.set(false);
  remoteDesktopViewerId.set(null);
  remoteDesktopSessionId.set(null);
  remoteDesktopUnlocking.set(false);
  remoteDesktopLocking.set(false);
  lockSupported.set(false);
  remoteDesktopNativeTouch.set(false);
  if (remoteDesktopTouchMode() === "tablet") remoteDesktopTouchMode.set("pointAndDrag");
  remoteDesktopStats.set(null);
  remoteDesktopHostAllowUnlock.set(false);
  remoteDesktopHostScreenLocked.set(false);

  if (!options?.keepWindow) {
    remoteDesktopWindowHost()?.close();
  }

  const tasks: Array<Promise<unknown>> = [];
  if (tunnel) {
    tasks.push(tunnel.owner.close(tunnel.id).catch(() => undefined));
  }
  if (viewerId && connection) {
    tasks.push(invokeLocalViewer(connection, "remote_desktop_local_viewer_close", { viewerId }).catch(() => undefined));
  } else if (sessionId && target?.deviceId) {
    tasks.push(
      invokeCommand(
        "remote_desktop_close",
        { sessionId, reason: "viewer_closed" },
        desktopRoute(target.deviceId, target.requireFleet),
      ).catch(() => undefined),
    );
  }
  if (tasks.length > 0) {
    const teardown = Promise.all(tasks).then(() => undefined);
    pendingClosePromise = teardown;
    await teardown;
    if (pendingClosePromise === teardown) {
      pendingClosePromise = null;
    }
  }
}

type HostConnection = ReturnType<typeof backendConnection>;
interface IncomingStatus { activeSessions: RemoteDesktopHostSessionInfo[] }
let indicatorRevision = 0;

function currentHost(connection: HostConnection): boolean {
  return localDesktopSettingsAvailable() && connection === backendConnection();
}

/** A snapshot is authoritative only until a newer event or read starts. */
async function refreshIncoming(connection: HostConnection): Promise<void> {
  const revision = ++indicatorRevision;
  const status = await invokeIncomingDesktop<IncomingStatus>(connection);
  if (revision !== indicatorRevision || !currentHost(connection)) return;
  if (Array.isArray(status?.activeSessions)) remoteDesktopHostSessions.set(status.activeSessions);
}

/** A negative or lost receipt does not mean the session ended. Always check
 * the original host again unless its indicator has already confirmed removal. */
export async function disconnectIncomingHostSession(sessionId: string): Promise<void> {
  const connection = backendConnection();
  const revision = indicatorRevision;
  const listed = () => remoteDesktopHostSessions().some(item => item.sessionId === sessionId);
  if (!listed() || !currentHost(connection)) return;
  try {
    const result = await invokeIncomingDesktop<{ closed: boolean }>(connection, {
      sessionId, reason: "disconnected_by_host",
    });
    if (!currentHost(connection) || !listed()) return;
    if (result?.closed === true && revision === indicatorRevision) {
      indicatorRevision++;
      remoteDesktopHostSessions.update(list => list.filter(s => s.sessionId !== sessionId));
      return;
    }
  } catch {
    if (!currentHost(connection) || !listed()) return;
  }
  await refreshIncoming(connection).catch(() => undefined);
  if (currentHost(connection) && listed()) {
    pushToast(tr("remoteDesktop.error.disconnectUnconfirmed"), "error");
  }
}

/** Subscribes to owner-only host indicator events so the controlled desktop shows a live pill. */
export function initRemoteDesktopHostIndicator(): void {
  if (indicatorInitialized || controllerPort()) return;
  indicatorInitialized = true;
  let owner: HostConnection | null = null;
  let lastSeq: number | null = null;
  const local = (origin?: string) =>
    owner && currentHost(owner) && (!origin || origin === entryDeviceId());
  const refresh = () => {
    if (owner) void refreshIncoming(owner).catch(() => undefined);
  };
  const unsub = listenEvent<IncomingStatus>(
    "remote-desktop://host-indicator",
    (payload, meta) => {
      if (!local(meta.origin) || !Array.isArray(payload?.activeSessions)) return;
      if (meta.seq !== null && lastSeq !== null && meta.seq <= lastSeq) return;
      if (meta.seq !== null) lastSeq = meta.seq;
      indicatorRevision++;
      remoteDesktopHostSessions.set(payload.activeSessions);
    },
  );
  const gaps = listenEvent<FleetEventsDropped>(EVENTS_DROPPED_EVENT, (gap, meta) => {
    if (!local(gap?.origin) || !local(meta.origin)) return;
    lastSeq = meta.seq;
    refresh();
  });
  effect(() => {
    const connection = localDesktopSettingsAvailable() ? backendConnection() : null;
    const connected = connection?.state() === "connected";
    untracked(() => {
      indicatorRevision++;
      if (owner !== connection) {
        owner = connection;
        lastSeq = null;
        remoteDesktopHostSessions.set([]);
      }
      if (connected) refresh();
    });
  });
  cleanup(() => {
    unsub();
    gaps();
    owner = null;
    indicatorRevision++;
    indicatorInitialized = false;
    remoteDesktopHostSessions.set([]);
  });
}

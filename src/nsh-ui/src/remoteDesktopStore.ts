// Frontend store for multi-device Remote Desktop powered by Sunshine (host) +
// Moonlight-Web (viewer) tunneled over OpenBitFun Link (EasyTier virtual TCP/UDP).
//
// Display-only state backed by `remote_desktop_*` OBP commands:
// - Native Desktop: `remote_desktop_local_viewer_open` (ControllerLocal) opens a managed
//   `127.0.0.1` Moonlight-Web stream session auto-paired with the target device's Sunshine
//   sidecar over EasyTier Link, displayed inside a dedicated standalone OS window.
// - Mobile / Browser controllers degrade loudly until host-hosted Moonlight-Web gateway
//   routing is enabled.

import { cleanup, computed, signal } from "nsh";
import { invokeCommand, listenEvent } from "./bridge";
import { controllerPort } from "./controller/controllerPort";
import { currentLocale, localizeHostError, tr } from "./i18n";
import { pushToast } from "./ui/overlays";

export type RemoteDesktopCodec = "h264" | "hevc" | "av1";
export type RemoteDesktopTransportMode = "sunshine_moonlight";
export type RemoteDesktopRouteTier =
  | "direct_lan"
  | "direct_wan"
  | "relayed_peer"
  | "relayed_server"
  | "unknown";

export type RemoteDesktopResolution = "window" | "720p" | "1080p" | "1440p" | "4k";
export type RemoteDesktopMouseMode = "follow" | "relative" | "localCursor";
export type RemoteDesktopShortcutId = "win" | "task_manager" | "alt_tab" | "print_screen";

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
  encodeMs: number;
  decodeMs: number;
  framesEncoded: number;
  framesSkippedIdle: number;
  secureDesktopActive: boolean;
  audioEnabled: boolean;
  privacyScreenActive: boolean;
}

export interface RemoteDesktopHostSessionInfo {
  sessionId: string;
  controllerName: string;
  controllerDeviceId?: string | null;
  startedAtMs: number;
  displayName: string;
  transportMode: RemoteDesktopTransportMode;
  routeTier: RemoteDesktopRouteTier;
  privacyScreenActive: boolean;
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
}

interface ControlResponse {
  ok: boolean;
  activeDisplay?: RemoteDesktopDisplayInfo | null;
  displays?: RemoteDesktopDisplayInfo[] | null;
  stats?: RemoteDesktopStats | null;
  notice?: string | null;
}

export interface RemoteDesktopStreamPreferences {
  resolution: RemoteDesktopResolution;
  language: "zh-CN" | "en";
}

export interface RemoteDesktopWebViewBridge {
  reloadStream(prefs: RemoteDesktopStreamPreferences): void;
  setMouseMode(mode: RemoteDesktopMouseMode): void;
  setShowStats(enabled: boolean): void;
  lockMouse(): void;
  sendShortcut(shortcut: RemoteDesktopShortcutId): void;
}

export const remoteDesktopOpen = signal(false);
export const remoteDesktopEverOpened = signal(false);
export const remoteDesktopTarget = signal<{ deviceId: string; deviceName: string } | null>(null);
export const remoteDesktopPhase = signal<"idle" | "connecting" | "connected" | "error">("idle");
export const remoteDesktopError = signal<string | null>(null);
export const remoteDesktopViewerUrl = signal<string | null>(null);
export const remoteDesktopSessionId = signal<string | null>(null);
export const remoteDesktopViewerId = signal<string | null>(null);
export const remoteDesktopDisplays = signal<RemoteDesktopDisplayInfo[]>([]);
export const remoteDesktopRouteTier = signal<RemoteDesktopRouteTier>("unknown");
export const remoteDesktopTransportMode = signal<RemoteDesktopTransportMode>("sunshine_moonlight");
export const remoteDesktopCodec = signal<RemoteDesktopCodec>("h264");
export const remoteDesktopStats = signal<RemoteDesktopStats | null>(null);

// Ephemeral viewer display & input controls owned by the desktop window toolbar.
export const remoteDesktopResolution = signal<RemoteDesktopResolution>("1080p");
export const remoteDesktopMouseMode = signal<RemoteDesktopMouseMode>("follow");
export const remoteDesktopShowStats = signal(false);

export interface RemoteDesktopWindowHost {
  open(title: string): void;
  close(): void;
  focus(): void;
  setTitle(title: string): void;
}

const remoteDesktopWindowHost = signal<RemoteDesktopWindowHost | null>(null);
export const remoteDesktopNativeWindowAvailable = computed(() => remoteDesktopWindowHost() !== null);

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
let openSeq = 0;
let indicatorInitialized = false;

function stopStatsPolling(): void {
  if (statsTimer !== null) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
}

function startStatsPolling(deviceId: string, sessionId: string): void {
  stopStatsPolling();
  statsTimer = setInterval(() => {
    if (!remoteDesktopOpen() || remoteDesktopSessionId() !== sessionId) {
      stopStatsPolling();
      return;
    }
    void invokeCommand<ControlResponse>(
      "remote_desktop_control",
      { sessionId, control: { action: "get_stats" } },
      { target: deviceId },
    )
      .then(res => {
        if (remoteDesktopSessionId() !== sessionId) return;
        if (res?.stats) {
          remoteDesktopStats.set(res.stats);
          remoteDesktopRouteTier.set(res.stats.routeTier);
          remoteDesktopCodec.set(res.stats.codec);
        }
        if (Array.isArray(res?.displays) && res.displays.length > 0) {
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
    language: currentMoonlightLanguage(),
  };
}

/**
 * Rewrites the `stream.html` query parameters inside either `/api/session-login?token=...&redirect=...`
 * or a direct `/stream.html?...` URL so initial connects honor the user's chosen resolution and UI
 * language while letting Moonlight-Web manage frame rate and bitrate automatically.
 */
export function applyStreamPreferencesToViewerUrl(
  viewerUrl: string,
  prefs: RemoteDesktopStreamPreferences,
): string {
  try {
    const outer = new URL(viewerUrl);
    const applyParams = (params: URLSearchParams) => {
      const videoSize = prefs.resolution === "window" ? "native" : prefs.resolution;
      params.set("videoSize", videoSize);
      params.delete("videoSizeCustom.width");
      params.delete("videoSizeCustom.height");
      params.delete("fps");
      params.delete("bitrate");
      params.set("dataTransport", "auto");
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

export function setRemoteDesktopMouseMode(mode: RemoteDesktopMouseMode): void {
  remoteDesktopMouseMode.set(mode);
  activeWebViewBridge?.setMouseMode(mode);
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
  activeWebViewBridge?.sendShortcut(shortcut);
}

/** Human-readable error mapping for explicit host refusal, sidecar, and permission codes. */
export function formatRemoteDesktopError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  if (raw.includes("remote_control_disabled")) return tr("remoteDesktop.error.controlDisabled");
  if (raw.includes("sunshine_not_installed")) return tr("remoteDesktop.error.sunshineNotInstalled");
  if (raw.includes("moonlight_web_not_installed")) {
    return tr("remoteDesktop.error.moonlightNotInstalled");
  }
  if (raw.includes("remote_desktop_upgrade_required")) {
    return tr("remoteDesktop.error.upgradeRequired");
  }
  if (raw.includes("mobile_unsupported") || raw.includes("unsupported_controller")) {
    return tr("remoteDesktop.error.desktopControllerRequired");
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

function defaultSessionConfig() {
  const [maxWidth, maxHeight] = resolutionDimensions(remoteDesktopResolution());
  return {
    displayId: null,
    maxWidth,
    maxHeight,
    targetFps: 60,
    codec: "h264" as RemoteDesktopCodec,
    chroma444: false,
    enableAudio: true,
    enableClipboard: true,
    privacyScreen: false,
    virtualDisplay: false,
    transportMode: "sunshine_moonlight" as RemoteDesktopTransportMode,
    swapCmdCtrl: false,
  };
}

function formatWindowTitle(deviceName: string): string {
  const clean = deviceName.trim();
  return clean ? `${clean} · ${tr("device.remoteDesktop")}` : tr("device.remoteDesktop");
}

/** Opens a live Remote Desktop session to `deviceId` (or reconnects when `forceReconnect` is set). */
export async function openRemoteDesktop(
  deviceId: string,
  deviceName: string,
  options?: { forceReconnect?: boolean },
): Promise<void> {
  if (!deviceId) return;
  const currentTarget = remoteDesktopTarget();
  const phase = remoteDesktopPhase();
  if (
    !options?.forceReconnect &&
    remoteDesktopOpen() &&
    currentTarget?.deviceId === deviceId &&
    (phase === "connecting" || phase === "connected")
  ) {
    remoteDesktopWindowHost()?.focus();
    return;
  }
  if (remoteDesktopOpen()) {
    await closeRemoteDesktop({ keepWindow: true });
  }
  const seq = ++openSeq;
  remoteDesktopEverOpened.set(true);
  remoteDesktopTarget.set({ deviceId, deviceName });
  remoteDesktopOpen.set(true);
  remoteDesktopPhase.set("connecting");
  remoteDesktopError.set(null);
  remoteDesktopViewerUrl.set(null);
  remoteDesktopStats.set(null);
  remoteDesktopRouteTier.set("unknown");
  remoteDesktopWindowHost()?.open(formatWindowTitle(deviceName));

  const port = controllerPort();
  try {
    if (port) {
      // Mobile and browser controllers cannot spawn desktop Moonlight-Web sidecars locally.
      throw new Error("unsupported_controller");
    }

    const res = await invokeCommand<LocalViewerOpenResponse>(
      "remote_desktop_local_viewer_open",
      {
        targetDeviceId: deviceId,
        targetDeviceName: deviceName,
        config: defaultSessionConfig(),
      },
    );
    if (seq !== openSeq) {
      void invokeCommand("remote_desktop_local_viewer_close", { viewerId: res.viewerId }).catch(() => undefined);
      return;
    }
    remoteDesktopViewerId.set(res.viewerId);
    remoteDesktopSessionId.set(res.sessionId);
    remoteDesktopViewerUrl.set(
      applyStreamPreferencesToViewerUrl(res.viewerUrl, currentStreamPreferences()),
    );
    remoteDesktopTransportMode.set(res.transportMode);
    remoteDesktopRouteTier.set(res.routeTier);
    remoteDesktopCodec.set(res.codec);
    remoteDesktopDisplays.set(res.displays ?? []);
    remoteDesktopPhase.set("connected");
    startStatsPolling(deviceId, res.sessionId);
  } catch (error) {
    if (seq !== openSeq) return;
    remoteDesktopError.set(formatRemoteDesktopError(error));
    remoteDesktopPhase.set("error");
  }
}

/** Closes the active remote desktop session cleanly across local Moonlight bridge and remote host. */
export async function closeRemoteDesktop(options?: { keepWindow?: boolean }): Promise<void> {
  openSeq++;
  stopStatsPolling();
  const viewerId = remoteDesktopViewerId();
  const sessionId = remoteDesktopSessionId();
  const target = remoteDesktopTarget();

  remoteDesktopOpen.set(false);
  remoteDesktopPhase.set("idle");
  remoteDesktopError.set(null);
  remoteDesktopViewerUrl.set(null);
  remoteDesktopViewerId.set(null);
  remoteDesktopSessionId.set(null);
  remoteDesktopStats.set(null);

  if (!options?.keepWindow) {
    remoteDesktopWindowHost()?.close();
  }

  const port = controllerPort();
  if (viewerId && !port) {
    void invokeCommand("remote_desktop_local_viewer_close", { viewerId }).catch(() => undefined);
  } else if (sessionId && target?.deviceId) {
    void invokeCommand(
      "remote_desktop_close",
      { sessionId, reason: "viewer_closed" },
      { target: target.deviceId },
    ).catch(() => undefined);
  }
}

/** Disconnects an active incoming session controlling THIS desktop machine. */
export async function disconnectIncomingHostSession(sessionId: string): Promise<void> {
  try {
    await invokeCommand("remote_desktop_close", { sessionId, reason: "disconnected_by_host" });
    remoteDesktopHostSessions.update(list => list.filter(s => s.sessionId !== sessionId));
  } catch (error) {
    pushToast(formatRemoteDesktopError(error), "error");
  }
}

/** Subscribes to owner-only host indicator events so the controlled desktop shows a live pill. */
export function initRemoteDesktopHostIndicator(): void {
  if (indicatorInitialized || controllerPort()) return;
  indicatorInitialized = true;
  void invokeCommand<{ activeSessions?: RemoteDesktopHostSessionInfo[] }>("remote_desktop_host_status", {})
    .then(res => {
      if (Array.isArray(res?.activeSessions)) remoteDesktopHostSessions.set(res.activeSessions);
    })
    .catch(() => undefined);

  const unsub = listenEvent<{ activeSessions?: RemoteDesktopHostSessionInfo[] }>(
    "remote-desktop://host-indicator",
    payload => {
      remoteDesktopHostSessions.set(Array.isArray(payload?.activeSessions) ? payload.activeSessions : []);
    },
  );
  cleanup(() => {
    unsub();
    indicatorInitialized = false;
  });
}

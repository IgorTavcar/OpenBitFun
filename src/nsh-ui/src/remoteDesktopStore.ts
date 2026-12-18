// Frontend store for multi-device Remote Desktop powered by Sunshine (host) +
// Moonlight-Web (viewer) tunneled over OpenBitFun Link (EasyTier virtual TCP/UDP).
//
// Display-only state backed by `remote_desktop_*` OBP commands:
// - Native Desktop: `remote_desktop_local_viewer_open` (ControllerLocal) opens a managed
//   `127.0.0.1` Moonlight-Web stream session auto-paired with the target device's Sunshine
//   sidecar over EasyTier Link, displayed inside a dedicated standalone OS window.
// - Native Mobile (iOS / Android / HarmonyOS): `remote_desktop_open({ hostViewer: true })`
//   runs `moonlight-web` on the controlled host and streams over a Link TCP tunnel opened
//   by `controllerPort().remoteDesktopTunnel` into the full-viewport `<WebView>`.
// - Browser controllers degrade loudly with `unsupported_controller`.

import { cleanup, Clipboard, computed, platform, signal } from "nsh";
import { entryDeviceId, invokeCommand, invokeRawCommand, listenEvent } from "./bridge";
import { controllerPort } from "./controller/controllerPort";
import { controllerAccount } from "./controller/controllerStore";
import { currentLocale, localizeHostError, tr } from "./i18n";
import { pushToast } from "./ui/overlays";

export type RemoteDesktopCodec = "h264" | "hevc" | "av1";
export type RemoteDesktopTransportMode = "sunshine_moonlight";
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
export type RemoteDesktopTouchMode = "pointAndDrag" | "mouseRelative" | "touch" | "localCursor";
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

interface HostCapabilities {
  supportsHostViewer?: boolean;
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
  reloadStream(prefs: RemoteDesktopStreamPreferences): void;
  setMouseMode(mode: RemoteDesktopMouseMode): void;
  setTouchMode?(mode: RemoteDesktopTouchMode): void;
  openKeyboard?(): void;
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
export const remoteDesktopDataTransport = signal<RemoteDesktopDataTransport>("auto");
export const remoteDesktopCodec = signal<RemoteDesktopCodec>("hevc");
export const remoteDesktopStats = signal<RemoteDesktopStats | null>(null);
export const remoteDesktopHostAllowUnlock = signal(false);
export const remoteDesktopHostScreenLocked = signal(false);
export const remoteDesktopUnlocking = signal(false);

// Ephemeral viewer display & input controls owned by the desktop / mobile toolbar.
// Default profile: HEVC preferred + 1080p + 15 fps + 4 Mbps (4000 kbps).
export const remoteDesktopResolution = signal<RemoteDesktopResolution>("1080p");
export const remoteDesktopFps = signal<RemoteDesktopFps>(15);
export const remoteDesktopBitrateKbps = signal<RemoteDesktopBitrateKbps>(4000);
export const remoteDesktopClipboardSync = signal(true);
export const remoteDesktopMouseMode = signal<RemoteDesktopMouseMode>("follow");
export const remoteDesktopTouchMode = signal<RemoteDesktopTouchMode>("pointAndDrag");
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

const defaultClipboardAdapter: RemoteDesktopClipboardAdapter = {
  readText: () => Clipboard.readText(),
  writeText: async text => {
    await Clipboard.writeText(text);
  },
  readImagePngBase64: async () => {
    const image = await Clipboard.readImage().catch(() => null);
    if (!image?.url) return null;
    const response = await fetch(image.url);
    const bytes = new Uint8Array(await response.arrayBuffer());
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
let clipboardTimer: ReturnType<typeof setInterval> | null = null;
let clipboardInFlight = false;
let clipboardInitialized = false;
let lastLocalClipboardKey: string | null = null;
let remoteClipboardSeq = 0;
let openSeq = 0;
let indicatorInitialized = false;
let activeMobileTunnelId: number | null = null;
let pendingClosePromise: Promise<void> | null = null;

function stopStatsPolling(): void {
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
  clipboardInFlight = false;
  clipboardInitialized = false;
  lastLocalClipboardKey = null;
  remoteClipboardSeq = 0;
}

interface LocalClipboardSnapshot {
  key: string;
  text: string | null;
  imagePngBase64: string | null;
}

async function readLocalMobileClipboard(): Promise<LocalClipboardSnapshot | null> {
  try {
    const text = await activeClipboardAdapter.readText();
    if (typeof text === "string" && text.length > 0) {
      return { key: `t:${text}`, text, imagePngBase64: null };
    }
  } catch {
    // Fall through to image check.
  }
  if (activeClipboardAdapter.readImagePngBase64) {
    try {
      const b64 = await activeClipboardAdapter.readImagePngBase64();
      if (typeof b64 === "string" && b64.length > 0) {
        return { key: `i:${b64}`, text: null, imagePngBase64: b64 };
      }
    } catch {
      // Clipboard empty or image unavailable.
    }
  }
  return null;
}

/**
 * Runs one bidirectional clipboard sync tick for mobile controllers (text + lossless PNG images,
 * unlimited size) over `remote_desktop_control`. Desktop controllers sync text, images, and
 * files/folders directly in Rust over the dedicated EasyTier Link TCP clipboard channel.
 */
export async function syncRemoteDesktopClipboardOnce(
  deviceId: string,
  sessionId: string,
): Promise<boolean> {
  if (
    !remoteDesktopClipboardSync() ||
    !remoteDesktopOpen() ||
    remoteDesktopSessionId() !== sessionId ||
    clipboardInFlight
  ) {
    return true;
  }
  clipboardInFlight = true;
  const target = deviceId === "local" ? undefined : deviceId;
  try {
    const local = await readLocalMobileClipboard();

    if (!clipboardInitialized) {
      clipboardInitialized = true;
      if (local) {
        const setRes = await invokeCommand<ControlResponse>(
          "remote_desktop_control",
          {
            sessionId,
            control: {
              action: "set_clipboard",
              text: local.text,
              imagePngBase64: local.imagePngBase64,
            },
          },
          { target },
        );
        if (remoteDesktopSessionId() !== sessionId) return false;
        lastLocalClipboardKey = local.key;
        if (typeof setRes?.clipboardSeq === "number") {
          remoteClipboardSeq = setRes.clipboardSeq;
        }
        return true;
      }
      lastLocalClipboardKey = "";
    }

    // 1. Mobile Controller -> Host: push whenever local text or image changed.
    if (local && local.key !== lastLocalClipboardKey) {
      const setRes = await invokeCommand<ControlResponse>(
        "remote_desktop_control",
        {
          sessionId,
          control: {
            action: "set_clipboard",
            text: local.text,
            imagePngBase64: local.imagePngBase64,
          },
        },
        { target },
      );
      if (remoteDesktopSessionId() !== sessionId) return false;
      lastLocalClipboardKey = local.key;
      if (typeof setRes?.clipboardSeq === "number") {
        remoteClipboardSeq = setRes.clipboardSeq;
      }
      return true;
    }

    // 2. Host -> Mobile Controller: pull whenever host clipboard sequence advanced.
    const getRes = await invokeCommand<ControlResponse>(
      "remote_desktop_control",
      { sessionId, control: { action: "get_clipboard", sinceSeq: remoteClipboardSeq } },
      { target },
    );
    if (remoteDesktopSessionId() !== sessionId) return false;
    if (typeof getRes?.clipboardSeq === "number") {
      remoteClipboardSeq = getRes.clipboardSeq;
    }
    if (getRes?.clipboardChanged) {
      if (typeof getRes.clipboardText === "string") {
        const key = `t:${getRes.clipboardText}`;
        if (key !== lastLocalClipboardKey) {
          lastLocalClipboardKey = key;
          await activeClipboardAdapter.writeText(getRes.clipboardText).catch(() => undefined);
        }
      } else if (
        typeof getRes.clipboardImagePngBase64 === "string" &&
        getRes.clipboardImagePngBase64.length > 0 &&
        activeClipboardAdapter.writeImagePngBase64
      ) {
        const key = `i:${getRes.clipboardImagePngBase64}`;
        if (key !== lastLocalClipboardKey) {
          lastLocalClipboardKey = key;
          await activeClipboardAdapter
            .writeImagePngBase64(getRes.clipboardImagePngBase64)
            .catch(() => undefined);
        }
      }
    }
    return true;
  } catch {
    return true;
  } finally {
    clipboardInFlight = false;
  }
}

function startClipboardSync(deviceId: string, sessionId: string): void {
  stopClipboardSync();
  void syncRemoteDesktopClipboardOnce(deviceId, sessionId);
  clipboardTimer = setInterval(() => {
    if (!remoteDesktopOpen() || remoteDesktopSessionId() !== sessionId) {
      stopClipboardSync();
      return;
    }
    void syncRemoteDesktopClipboardOnce(deviceId, sessionId);
  }, 650);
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
      { target: deviceId === "local" ? undefined : deviceId },
    )
      .then(res => {
        if (remoteDesktopSessionId() !== sessionId) return;
        if (res?.stats) {
          remoteDesktopStats.set(res.stats);
          remoteDesktopRouteTier.set(res.stats.routeTier);
          remoteDesktopCodec.set(res.stats.codec);
          remoteDesktopHostScreenLocked.set(Boolean(res.stats.secureDesktopActive));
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

export function toggleRemoteDesktopClipboardSync(): void {
  const next = !remoteDesktopClipboardSync();
  remoteDesktopClipboardSync.set(next);
  const sessionId = remoteDesktopSessionId();
  const target = remoteDesktopTarget();
  if (sessionId && target?.deviceId && remoteDesktopOpen()) {
    void invokeCommand<ControlResponse>(
      "remote_desktop_control",
      { sessionId, control: { action: "set_clipboard_sync", enabled: next } },
      { target: target.deviceId === "local" ? undefined : target.deviceId },
    ).catch(() => undefined);
  }
}

export function setRemoteDesktopMouseMode(mode: RemoteDesktopMouseMode): void {
  remoteDesktopMouseMode.set(mode);
  activeWebViewBridge?.setMouseMode(mode);
}

export function setRemoteDesktopTouchMode(mode: RemoteDesktopTouchMode): void {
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
  activeWebViewBridge?.sendShortcut(shortcut);
}

/** Sends an explicit unlock request to the controlled host during an active session. */
export async function unlockRemoteDesktop(): Promise<void> {
  const sessionId = remoteDesktopSessionId();
  const target = remoteDesktopTarget();
  if (!sessionId || !target?.deviceId || remoteDesktopUnlocking()) return;
  remoteDesktopUnlocking.set(true);
  try {
    const res = await invokeCommand<ControlResponse>(
      "remote_desktop_control",
      { sessionId, control: { action: "unlock" } },
      { target: target.deviceId === "local" ? undefined : target.deviceId },
    );
    remoteDesktopHostScreenLocked.set(false);
    pushToast(
      res?.notice === "already_unlocked"
        ? tr("remoteDesktop.alreadyUnlockedToast")
        : tr("remoteDesktop.unlockedToast"),
      "success",
    );
  } catch (error) {
    pushToast(formatRemoteDesktopError(error), "error");
  } finally {
    remoteDesktopUnlocking.set(false);
  }
}

/** Loads this device's local-only "Allow unlocking this device" status (`ControllerLocal`). */
export async function loadRemoteDesktopUnlockStatus(): Promise<void> {
  if (controllerPort()) return;
  try {
    const status = await invokeRawCommand<RemoteDesktopUnlockStatus>("remote_desktop_unlock_status", {});
    if (status && typeof status === "object") {
      remoteDesktopUnlockStatus.set({
        enabled: status.enabled === true,
        hasPassword: status.hasPassword === true,
        supported: status.supported !== false,
        helperReady: status.helperReady === true,
        setupReason: typeof status.setupReason === "string" ? status.setupReason : null,
        username: typeof status.username === "string" ? status.username : "",
        platform: typeof status.platform === "string" ? status.platform : platform.os,
        screenLocked: status.screenLocked === true,
      });
    }
  } catch {
    // Minimal test backends may not register unlock status.
  } finally {
    remoteDesktopUnlockLoaded.set(true);
  }
}

/** Updates local-only "Allow unlocking this device" settings (encrypts locally or wipes on disable). */
export async function saveRemoteDesktopUnlock(input: {
  enabled: boolean;
  password?: string;
  username?: string;
}): Promise<RemoteDesktopUnlockStatus> {
  remoteDesktopUnlockSaving.set(true);
  try {
    const next = await invokeCommand<RemoteDesktopUnlockStatus>("remote_desktop_set_unlock", {
      enabled: input.enabled,
      password: input.password ?? null,
      username: input.username ?? null,
    });
    const normalized: RemoteDesktopUnlockStatus = {
      enabled: next?.enabled === true,
      hasPassword: next?.hasPassword === true,
      supported: next?.supported !== false,
      helperReady: next?.helperReady === true,
      setupReason: typeof next?.setupReason === "string" ? next.setupReason : null,
      username: typeof next?.username === "string" ? next.username : "",
      platform: typeof next?.platform === "string" ? next.platform : platform.os,
      screenLocked: next?.screenLocked === true,
    };
    remoteDesktopUnlockStatus.set(normalized);
    remoteDesktopUnlockLoaded.set(true);
    return normalized;
  } finally {
    remoteDesktopUnlockSaving.set(false);
  }
}

/** Human-readable error mapping for explicit host refusal, sidecar, unlock, and permission codes. */
export function formatRemoteDesktopError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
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
    targetFps: remoteDesktopFps(),
    bitrateKbps: remoteDesktopBitrateKbps(),
    codec: "hevc" as RemoteDesktopCodec,
    chroma444: false,
    enableAudio: true,
    enableClipboard: remoteDesktopClipboardSync(),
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
  remoteDesktopHostAllowUnlock.set(false);
  remoteDesktopHostScreenLocked.set(false);
  remoteDesktopWindowHost()?.open(formatWindowTitle(deviceName));

  // Wait for any in-flight teardown from a prior disconnect so the host releases Link
  // virtual ports cleanly before we open the new session.
  if (pendingClosePromise) {
    await pendingClosePromise.catch(() => undefined);
    if (seq !== openSeq) return;
  }

  const port = controllerPort();
  try {
    if (port) {
      if (!port.remoteDesktopTunnel) {
        // Browser controllers cannot open raw EasyTier TCP tunnels directly.
        throw new Error("unsupported_controller");
      }

      const linkTargetId = deviceId === "local" ? (entryDeviceId() ?? "") : deviceId;
      if (!linkTargetId) {
        throw new Error("unreachable");
      }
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
          config: defaultSessionConfig(),
        },
        { target: deviceId === "local" ? undefined : deviceId },
      );

      if (!opened.hostViewerPort || !opened.hostViewerPath) {
        void invokeCommand(
          "remote_desktop_close",
          { sessionId: opened.sessionId, reason: "host_viewer_unavailable" },
          { target: deviceId === "local" ? undefined : deviceId },
        ).catch(() => undefined);
        throw new Error("moonlight_web_not_installed");
      }

      const tunnel = await port.remoteDesktopTunnel.open(linkTargetId, opened.hostViewerPort);
      if (seq !== openSeq) {
        void port.remoteDesktopTunnel.close(tunnel.tunnelId);
        void invokeCommand(
          "remote_desktop_close",
          { sessionId: opened.sessionId, reason: "cancelled" },
          { target: deviceId === "local" ? undefined : deviceId },
        ).catch(() => undefined);
        return;
      }

      activeMobileTunnelId = tunnel.tunnelId;
      remoteDesktopDataTransport.set("websocket");
      remoteDesktopViewerId.set(null);
      remoteDesktopSessionId.set(opened.sessionId);
      remoteDesktopTransportMode.set(opened.transportMode);
      remoteDesktopRouteTier.set(opened.routeTier);
      remoteDesktopCodec.set(opened.codec);
      remoteDesktopDisplays.set(opened.displays ?? []);
      remoteDesktopHostAllowUnlock.set(Boolean(opened.capabilities?.allowUnlockDevice));
      remoteDesktopHostScreenLocked.set(Boolean(opened.capabilities?.screenLocked));
      const baseUrl = `http://127.0.0.1:${tunnel.localPort}${opened.hostViewerPath}`;
      remoteDesktopViewerUrl.set(
        applyStreamPreferencesToViewerUrl(baseUrl, currentStreamPreferences()),
      );
      remoteDesktopPhase.set("connected");
      startStatsPolling(deviceId, opened.sessionId);
      startClipboardSync(deviceId, opened.sessionId);

      if (opened.unlockedAutomatically) {
        pushToast(tr("remoteDesktop.unlockedAutomatically"), "success");
      } else if (opened.capabilities?.screenLocked && !opened.capabilities?.allowUnlockDevice) {
        pushToast(tr("remoteDesktop.lockedHint"), "info");
      }
      return;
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
    remoteDesktopDataTransport.set("auto");
    remoteDesktopViewerId.set(res.viewerId);
    remoteDesktopSessionId.set(res.sessionId);
    remoteDesktopViewerUrl.set(
      applyStreamPreferencesToViewerUrl(res.viewerUrl, currentStreamPreferences()),
    );
    remoteDesktopTransportMode.set(res.transportMode);
    remoteDesktopRouteTier.set(res.routeTier);
    remoteDesktopCodec.set(res.codec);
    remoteDesktopDisplays.set(res.displays ?? []);
    remoteDesktopHostAllowUnlock.set(Boolean(res.allowUnlockDevice));
    remoteDesktopPhase.set("connected");
    startStatsPolling(deviceId, res.sessionId);
    // Desktop controllers stream text, images, and files directly in Rust over the Link TCP
    // clipboard channel (`clipboardChannelConnected === true`).
    if (res.unlockedAutomatically) {
      pushToast(tr("remoteDesktop.unlockedAutomatically"), "success");
    }
  } catch (error) {
    if (seq !== openSeq) return;
    remoteDesktopError.set(formatRemoteDesktopError(error));
    remoteDesktopPhase.set("error");
  }
}

/** Closes the active remote desktop session cleanly across local Moonlight bridge, mobile tunnel, and remote host. */
export async function closeRemoteDesktop(options?: { keepWindow?: boolean }): Promise<void> {
  openSeq++;
  stopStatsPolling();
  stopClipboardSync();
  const viewerId = remoteDesktopViewerId();
  const sessionId = remoteDesktopSessionId();
  const target = remoteDesktopTarget();
  const tunnelId = activeMobileTunnelId;
  activeMobileTunnelId = null;

  remoteDesktopOpen.set(false);
  remoteDesktopPhase.set("idle");
  remoteDesktopError.set(null);
  remoteDesktopViewerUrl.set(null);
  remoteDesktopViewerId.set(null);
  remoteDesktopSessionId.set(null);
  remoteDesktopStats.set(null);
  remoteDesktopHostAllowUnlock.set(false);
  remoteDesktopHostScreenLocked.set(false);

  if (!options?.keepWindow) {
    remoteDesktopWindowHost()?.close();
  }

  const port = controllerPort();
  const tasks: Array<Promise<unknown>> = [];
  if (tunnelId !== null && port?.remoteDesktopTunnel) {
    tasks.push(port.remoteDesktopTunnel.close(tunnelId).catch(() => undefined));
  }
  if (viewerId && !port) {
    tasks.push(invokeCommand("remote_desktop_local_viewer_close", { viewerId }).catch(() => undefined));
  } else if (sessionId && target?.deviceId) {
    tasks.push(
      invokeCommand(
        "remote_desktop_close",
        { sessionId, reason: "viewer_closed" },
        { target: target.deviceId === "local" ? undefined : target.deviceId },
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

// Focused UI contract tests for Remote Desktop menu placement, store lifecycle, and error mapping.

import { describe, expect, open, test } from "nsh/test";
import { layout, palette } from "../src/theme";
import type { BackendConnection } from "../src/backendConnection";
import { backendConnection, installBackendConnection, invokeLocalDesktopSetup } from "../src/bridge";
import { installControllerPort, type ControllerPort } from "../src/controller/controllerPort";
import { deviceMenuItems } from "../src/deviceActions";
import { tr } from "../src/i18n";
import {
  bindDesktopFiles, controlDesktopTransfer, desktopFileEndpoint, desktopFileStatus,
  desktopTransferLabel, dismissDesktopTransfer, revealDesktopTransfer, startDesktopTransfer,
} from "../src/remoteDesktopFiles";
import type { DeviceTreeNode } from "../src/deviceTree";
import {
  applyStreamPreferencesToViewerUrl,
  closeRemoteDesktop,
  formatRemoteDesktopError,
  installRemoteDesktopClipboardAdapter,
  installRemoteDesktopWebViewBridge,
  loadRemoteDesktopUnlockStatus,
  lockRemoteDesktopMouse,
  openRemoteDesktop,
  openRemoteDesktopKeyboard,
  remoteDesktopBitrateKbps,
  remoteDesktopClipboardSync,
  remoteDesktopCodec,
  remoteDesktopDataTransport,
  remoteDesktopDisplays,
  remoteDesktopError,
  remoteDesktopFps,
  remoteDesktopHostAllowUnlock,
  remoteDesktopMouseMode,
  remoteDesktopNativeWindowAvailable,
  remoteDesktopOpen,
  receiveRemoteDesktopViewerEvent,
  remoteDesktopReconnecting,
  remoteDesktopActiveDisplay,
  remoteDesktopSessionId,
  switchRemoteDesktopDisplay,
  type ViewerCommand,
  remoteDesktopPhase,
  remoteDesktopResolution,
  remoteDesktopRouteTier,
  remoteDesktopShowStats,
  remoteDesktopTouchMode,
  remoteDesktopNativeTouch,
  remoteDesktopUnlockStatus,
  remoteDesktopViewerUrl,
  remoteDesktopViewerKeyboardVisible,
  saveRemoteDesktopUnlock,
  sendRemoteDesktopShortcut,
  setRemoteDesktopBitrateKbps,
  setRemoteDesktopFps,
  setRemoteDesktopMouseMode,
  setRemoteDesktopResolution,
  setRemoteDesktopTouchMode,
  syncRemoteDesktopClipboardOnce,
  toggleRemoteDesktopClipboardSync,
  toggleRemoteDesktopStats,
  unlockRemoteDesktop,
  type RemoteDesktopMouseMode,
  type RemoteDesktopShortcutId,
  type RemoteDesktopStreamPreferences,
  type RemoteDesktopTouchMode,
} from "../src/remoteDesktopStore";
import {
  installRemoteDesktopWindowDriver,
  REMOTE_DESKTOP_WINDOW_ID,
  remoteDesktopWindowFocused,
  startRemoteDesktopWindow,
} from "../src/remoteDesktopWindow";
import { buildMoonlightThemeScript, buildStreamReloadScript } from "../src/ui/RemoteDesktopOverlay";
import { canPasteFiles, copyWorkspacePath, pasteFromClipboard, workspaceFileClipboard } from "../src/fileStore";
import { activeWorkspaceId, deviceContext, selectWorkspace, workspaces } from "../src/state";
import { fleetNavigator } from "../src/fleetStore";

function mockNode(overrides: Partial<DeviceTreeNode> = {}): DeviceTreeNode {
  return {
    deviceId: "dev-remote-1",
    name: "Studio Mac",
    kind: "desktop",
    state: "online",
    isClient: false,
    rollup: null,
    expandedHint: true,
    workspaces: [],
    ...overrides,
  };
}

describe("Remote Desktop UI integration", () => {
  test("places Remote desktop immediately below SSH connections in the sidebar device menu", () => {
    installControllerPort(null);
    installBackendConnection({ ...backendConnection(), kind: "native" });
    const items = deviceMenuItems(mockNode());
    const sshIdx = items.findIndex(item => item.id === "device-ssh-dev-remote-1");
    const rdIdx = items.findIndex(item => item.id === "device-remote-desktop-dev-remote-1");
    expect(sshIdx).toBeGreaterThanOrEqual(0);
    expect(rdIdx).toBe(sshIdx + 1);
    expect(items[rdIdx]?.disabled).toBe(false);
    expect(items[rdIdx + 1]?.id).toBe("device-view-desktop-dev-remote-1");

    const localItems = deviceMenuItems(mockNode({ deviceId: "dev-local", isClient: true }));
    const localRd = localItems.find(item => item.id === "device-remote-desktop-dev-local");
    expect(localRd?.disabled).toBe(true);
    expect(localItems.find(item => item.id === "device-view-desktop-dev-local")?.disabled).toBe(true);
  });

  test("opens and closes a local loopback viewer bridge on native desktop", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const fakeConn: BackendConnection = {
      kind: "native",
      state: () => "connected",
      error: () => "",
      lastSeq: () => 0,
      async ready() {
        return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
      },
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        calls.push({ command, args: args ?? {} });
        if (command === "remote_desktop_local_viewer_open") {
          return {
            viewerId: "rdv-1",
            sessionId: "rd-1",
            viewerUrl:
              "http://127.0.0.1:49999/api/session-login?token=secret&redirect=%2Fstream.html%3FhostId%3D0%26appId%3D1",
            transportMode: "sunshine_moonlight",
            routeTier: "direct_lan",
            codec: "hevc",
            chroma444: true,
            activeDisplay: {
              id: "1",
              name: "Display 1 (Primary)",
              width: 3024,
              height: 1964,
              scaleFactor: 2,
              refreshHz: 120,
              isPrimary: true,
              isVirtual: false,
              originX: 0,
              originY: 0,
            },
            displays: [
              {
                id: "1",
                name: "Display 1 (Primary)",
                width: 3024,
                height: 1964,
                scaleFactor: 2,
                refreshHz: 120,
                isPrimary: true,
                isVirtual: false,
                originX: 0,
                originY: 0,
              },
            ],
          } as T;
        }
        return { closed: true } as T;
      },
      subscribe() {
        return () => undefined;
      },
    };
    installBackendConnection(fakeConn);

    await openRemoteDesktop("dev-remote-1", "Studio Mac");
    expect(remoteDesktopOpen()).toBe(true);
    expect(remoteDesktopPhase()).toBe("connected");
    expect(remoteDesktopRouteTier()).toBe("direct_lan");
    expect(remoteDesktopCodec()).toBe("hevc");
    expect(remoteDesktopDisplays().length).toBe(1);
    expect(remoteDesktopViewerUrl()).toContain("http://127.0.0.1:49999/api/session-login?token=");

    await closeRemoteDesktop();
    expect(remoteDesktopOpen()).toBe(false);
    expect(calls.some(c => c.command === "remote_desktop_local_viewer_open")).toBe(true);
    expect(calls.some(c => c.command === "remote_desktop_local_viewer_close")).toBe(true);
  });

  test("maps host refusal and sidecar codes to clear localized messages", () => {
    expect(formatRemoteDesktopError(new Error("remote_control_disabled: off"))).not.toContain(
      "remote_control_disabled",
    );
    expect(formatRemoteDesktopError(new Error("sunshine_not_installed: missing"))).not.toContain(
      "sunshine_not_installed",
    );
    expect(
      formatRemoteDesktopError(new Error("moonlight_web_not_installed: missing")),
    ).not.toContain("moonlight_web_not_installed");
    expect(
      formatRemoteDesktopError(new Error("macos_screen_recording_permission_required")),
    ).not.toContain("macos_screen_recording_permission_required");
  });

  test("opens an independent native desktop window instead of an in-window overlay and renders clean states", async () => {
    let openedId = "";
    let openedTitle = "";
    let focusCount = 0;
    let closeCount = 0;
    let triggerClosePress: (() => void) | undefined;

    const prevDriver = installRemoteDesktopWindowDriver({
      open(_render, options, events) {
        openedId = options.id ?? "";
        openedTitle = options.title ?? "";
        triggerClosePress = events.onClosePress;
        return {
          focus() {
            focusCount += 1;
          },
          show() {},
          close() {
            closeCount += 1;
            events.onClose?.();
          },
          setTitle(next) {
            openedTitle = next;
          },
          titleBarLeft: () => 78,
          titleBarRight: () => 0,
          isFullscreen: () => false,
          toggleFullscreen() {},
        };
      },
    });

    const stopWindow = startRemoteDesktopWindow({ force: true });
    try {
      expect(remoteDesktopNativeWindowAvailable()).toBe(true);

      await openRemoteDesktop("dev-remote-1", "LP-PC");
      expect(openedId).toBe(REMOTE_DESKTOP_WINDOW_ID);
      expect(openedTitle).toContain("LP-PC");
      expect(remoteDesktopPhase()).toBe("connected");

      // Re-clicking the same device focuses the existing standalone window instead of reopening.
      await openRemoteDesktop("dev-remote-1", "LP-PC");
      expect(focusCount).toBe(1);

      // Pressing the native window close button cleanly disconnects the session.
      triggerClosePress?.();
      expect(closeCount).toBe(1);
      expect(remoteDesktopOpen()).toBe(false);
    } finally {
      stopWindow();
      installRemoteDesktopWindowDriver(prevDriver);
    }
  });

  test("explains different host screen and input failures separately", () => {
    const codes = ["screen_share_denied", "screen_share_timeout", "display_unavailable",
      "screen_capture_failed", "input_permission_required"];
    const messages = codes.map(code => formatRemoteDesktopError(new Error(code)));
    expect(new Set(messages).size).toBe(codes.length);
    for (const code of codes) expect(formatRemoteDesktopError(code)).not.toContain(code);
    expect(formatRemoteDesktopError("unknown variant `glass_link`, expected `sunshine_moonlight`"))
      .toBe(formatRemoteDesktopError("view_only_unsupported"));
  });

  test("offers an explicit view-only retry for denied input on phones and standalone windows", async () => {
    for (const platform of ["android", "ios", "macos"] as const) {
      const desktop = platform === "macos";
      const width = desktop ? 960 : 320;
      const app = await open(desktop ? "./fixtures/remoteDesktopWindowApp.tsx" : "./fixtures/remoteDesktopMobileApp.tsx", {
        width, height: 638, platform,
        host: { params: { controlError: desktop ? "input_unavailable" : "input_permission_required" } },
      });
      await app.waitFor("id:remote-desktop-retry-view-only");
      expect(app.layout("remote-desktop-webview")).toBeNull();
      expect(app.texts().some(s => s.includes("input_permission") || s.includes("input_unavailable"))).toBe(false);
      const button = app.layout("id:remote-desktop-retry-view-only")!;
      expect(button.x).toBeGreaterThanOrEqual(0);
      expect(button.x + button.width).toBeLessThanOrEqual(width);
      await app.press("id:remote-desktop-retry-view-only");
      await app.waitFor("remote-desktop-webview");
      expect(app.layout("id:remote-desktop-view-only")).not.toBeNull();
      expect(app.layout("id:remote-desktop-retry-view-only")).toBeNull();
    }
    for (const controlError of ["remote_control_disabled", "screen_share_denied", "screen_recording_required"]) {
      const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
        width: 320, height: 680, platform: "android", host: { params: { controlError } },
      });
      await app.waitFor("remote-desktop-state-error");
      expect(app.layout("id:remote-desktop-retry-view-only")).toBeNull();
    }
  });

  test("renders full-bleed standalone Remote Desktop layout without overlapping states or host banner", async () => {
    const app = await open("./fixtures/remoteDesktopWindowApp.tsx", {
      width: 1280,
      height: 800,
      platform: "macos",
    });
    await app.waitFor("remote-desktop-webview");

    const toolbar = app.layout("id:remote-desktop-toolbar");
    const webview = app.layout("remote-desktop-webview");
    expect(toolbar).not.toBeNull();
    expect(toolbar?.width).toBe(1280);
    expect(toolbar?.height).toBe(layout.topBarHeight);

    expect(webview).not.toBeNull();
    expect(webview?.width).toBe(1280);
    expect(webview?.height).toBe(800 - layout.topBarHeight);

    // Neither the in-window fallback overlay, host banner, nor connecting/error states render when connected.
    expect(app.layout("id:remote-desktop-overlay")).toBeNull();
    expect(app.layout("remote-desktop-host-banner")).toBeNull();
    expect(app.layout("remote-desktop-state-connecting")).toBeNull();
    expect(app.layout("remote-desktop-state-error")).toBeNull();
    // Native display & controls toolbar buttons are mounted and visible.
    expect(app.layout("id:remote-desktop-display-menu")).not.toBeNull();
    expect(app.layout("id:remote-desktop-controls-menu")).not.toBeNull();
  });

  test("starts at 1080p/30fps/8Mbps and still applies legacy stream preferences", () => {
    expect(remoteDesktopResolution()).toBe("1080p");
    expect(remoteDesktopFps()).toBe(30);
    expect(remoteDesktopBitrateKbps()).toBe(8000);

    const base =
      "http://127.0.0.1:51234/api/session-login?token=abc&redirect=%2Fstream.html%3FhostId%3D7%26appId%3D9%26bitrate%3D15000%26fps%3D60";
    const rewritten = applyStreamPreferencesToViewerUrl(base, {
      resolution: "1440p",
      fps: 15,
      bitrateKbps: 4000,
      language: "zh-CN",
    });
    const outer = new URL(rewritten);
    expect(outer.searchParams.get("token")).toBe("abc");
    const inner = new URL(outer.searchParams.get("redirect") ?? "", outer.origin);
    expect(inner.pathname).toBe("/stream.html");
    expect(inner.searchParams.get("hostId")).toBe("7");
    expect(inner.searchParams.get("appId")).toBe("9");
    expect(inner.searchParams.get("videoSize")).toBe("1440p");
    expect(inner.searchParams.get("fps")).toBe("15");
    expect(inner.searchParams.get("bitrate")).toBe("4000");
    expect(inner.searchParams.get("language")).toBe("zh-CN");

    const fit = applyStreamPreferencesToViewerUrl(base, {
      resolution: "window",
      fps: 60,
      bitrateKbps: 8000,
      language: "en",
    });
    const fitInner = new URL(new URL(fit).searchParams.get("redirect") ?? "", "http://127.0.0.1:51234");
    expect(fitInner.searchParams.get("videoSize")).toBe("native");
    expect(fitInner.searchParams.get("fps")).toBe("60");
    expect(fitInner.searchParams.get("bitrate")).toBe("8000");

    // Reload script cancels the active Sunshine session cleanly before replacing location so
    // switching FPS / bitrate / resolution never freezes on a stale /resume.
    const reloadJs = buildStreamReloadScript({
      resolution: "1080p",
      fps: 60,
      bitrateKbps: 8000,
      language: "zh-CN",
      dataTransport: "auto",
    });
    expect(reloadJs).toContain("/api/host/cancel");
    expect(reloadJs).toContain('url.searchParams.set("fps", String(60))');
    expect(reloadJs).toContain('url.searchParams.set("bitrate", String(8000))');
  });

  test("dispatches live resolution, FPS, bitrate, mouse mode, stats, lock, and shortcut commands to the WebView bridge", async () => {
    const reloads: RemoteDesktopStreamPreferences[] = [];
    const mouseModes: RemoteDesktopMouseMode[] = [];
    const statsFlags: boolean[] = [];
    const shortcuts: RemoteDesktopShortcutId[] = [];
    let locks = 0;

    const prevBridge = installRemoteDesktopWebViewBridge({
      reloadStream: prefs => reloads.push(prefs),
      setMouseMode: mode => mouseModes.push(mode),
      setShowStats: enabled => statsFlags.push(enabled),
      lockMouse: () => {
        locks += 1;
      },
      sendShortcut: s => shortcuts.push(s),
    });

    try {
      await openRemoteDesktop("dev-remote-1", "Studio Mac");
      expect(remoteDesktopPhase()).toBe("connected");

      setRemoteDesktopResolution("1440p");
      setRemoteDesktopFps(60);
      setRemoteDesktopBitrateKbps(15000);
      expect(remoteDesktopResolution()).toBe("1440p");
      expect(remoteDesktopFps()).toBe(60);
      expect(remoteDesktopBitrateKbps()).toBe(15000);
      expect(reloads.length).toBe(3);
      expect(reloads[0]?.resolution).toBe("1440p");
      expect(reloads[1]?.fps).toBe(60);
      expect(reloads[2]?.bitrateKbps).toBe(15000);

      setRemoteDesktopMouseMode("relative");
      toggleRemoteDesktopStats();
      lockRemoteDesktopMouse();
      sendRemoteDesktopShortcut("task_manager");
      expect(remoteDesktopMouseMode()).toBe("relative");
      expect(remoteDesktopShowStats()).toBe(true);
      expect(mouseModes).toEqual(["relative"]);
      expect(statsFlags).toEqual([true]);
      expect(locks).toBe(1);
      expect(shortcuts).toEqual(["task_manager"]);

      // Reset preferences cleanly for other tests.
      setRemoteDesktopResolution("1080p");
      setRemoteDesktopFps(30);
      setRemoteDesktopBitrateKbps(8000);
      setRemoteDesktopMouseMode("follow");
      toggleRemoteDesktopStats();
      await closeRemoteDesktop();
    } finally {
      installRemoteDesktopWebViewBridge(prevBridge);
    }
  });

  test("waits for a real frame, ignores previous views and updates the Glass session without a reload", async () => {
    const messages: ViewerCommand[] = [];
    const calls: string[] = [];
    let confirm!: (ok: boolean) => void;
    const applied = new Promise<boolean>(resolve => { confirm = resolve; });
    const url = "http://127.0.0.1:56789/#" + "b".repeat(64);
    const send = (type: string, fields = {}) =>
      receiveRemoteDesktopViewerEvent(JSON.stringify({ port: "56789", type, ...fields }));
    const conn: BackendConnection = {
      kind: "native", state: () => "connected", error: () => "", lastSeq: () => 0,
      async ready() { return { version: "2.0.0", platform: "macos", dataDir: "/tmp" }; },
      async invoke<T>(name: string, args?: Record<string, unknown>): Promise<T> {
        calls.push(name);
        if (name === "remote_desktop_local_prepare_paste") {
          expect(args?.request).toEqual({ viewerId: "glass-v" });
          return await applied as T;
        }
        if (name === "remote_desktop_local_viewer_open") {
          const request = args?.request as { offerGlassLink?: boolean };
          expect(request.offerGlassLink).toBe(true);
          return {
            viewerId: "glass-v", sessionId: "glass-1", viewerUrl: url, transportMode: "glass_link",
            routeTier: "direct_lan", codec: "h264", clipboardChannelConnected: true,
          } as T;
        }
        return { closed: true } as T;
      },
      subscribe: () => () => undefined,
    };
    installBackendConnection(conn);
    const previous = installRemoteDesktopWebViewBridge({
      sendViewerCommand: m => messages.push(m),
      reloadStream: () => { throw new Error("must not restart a live session"); },
      setMouseMode() {}, setShowStats() {}, lockMouse() {}, sendShortcut() {},
    });
    try {
      await openRemoteDesktop("dev-remote-1", "Test host");
      expect(remoteDesktopViewerUrl()).toBe(url);
      expect(remoteDesktopPhase()).toBe("connecting");
      send("ready", { platform: "windows" });
      setRemoteDesktopTouchMode("tablet");
      expect(remoteDesktopTouchMode()).not.toBe("tablet");
      send("ready", { port: "56788", platform: "windows", nativeTouch: true, viewOnly: false });
      expect(remoteDesktopNativeTouch()).toBe(false);
      send("ready", { platform: "windows", nativeTouch: true, viewOnly: false });
      setRemoteDesktopTouchMode("tablet");
      expect(remoteDesktopTouchMode()).toBe("tablet");
      send("notice", { code: "native_touch_unavailable" });
      expect(remoteDesktopNativeTouch()).toBe(false);
      expect(remoteDesktopTouchMode()).toBe("pointAndDrag");
      send("frame", { port: "50000", width: 640, height: 480 });
      send("frame", { width: 0, height: 0 });
      expect(remoteDesktopPhase()).toBe("connecting");
      send("layout", { active: 2, displays: [
        { id: 2, width: 1080, height: 1920, x: -1080, y: 0, scale: 1, primary: false },
        { id: 0, width: 1920, height: 1080, x: 0, y: 0, scale: 1, primary: true },
      ] });
      expect(remoteDesktopActiveDisplay()).toBe("2");
      expect(remoteDesktopDisplays()[0]?.originX).toBe(-1080);
      send("frame", { width: 720, height: 1280, codec: "jpeg" });
      expect(remoteDesktopPhase()).toBe("connected");
      expect(remoteDesktopCodec()).toBe("jpeg");
      expect(messages.some(m => m.type === "pasteBarrier" && m.enabled)).toBe(true);
      send("preparePaste", { port: "54322", id: 1 });
      send("preparePaste", { id: "not a number" });
      expect(calls).not.toContain("remote_desktop_local_prepare_paste");
      send("preparePaste", { id: 2, viewerId: "other-viewer", command: "read_file" });
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(messages.filter(m => m.type === "pasteReady")).toEqual([]);
      confirm(true);
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(messages.filter(m => m.type === "pasteReady")).toEqual([{ type: "pasteReady", id: 2, ok: true }]);
      setRemoteDesktopResolution("window");
      expect(messages[messages.length - 1]).toEqual({
        type: "quality", targetFps: 30, maxWidth: 0, maxHeight: 0, bitrateKbps: 8000,
      });
      expect(remoteDesktopViewerUrl()).toBe(url);
      switchRemoteDesktopDisplay("0");
      expect(messages[messages.length - 1]).toEqual({ type: "display", id: 0 });
      const remaining = [{ id: 0, width: 1920, height: 1080, x: 0, y: 0, scale: 1, primary: true }];
      send("layout", { active: 2, displays: remaining });
      expect(remoteDesktopPhase()).toBe("select_display");
      send("frame", { width: 720, height: 1280, codec: "jpeg" });
      expect(remoteDesktopPhase()).toBe("select_display");
      const before = messages.length;
      switchRemoteDesktopDisplay("2");
      expect(messages.length).toBe(before);
      switchRemoteDesktopDisplay("0");
      expect(messages.length).toBe(before + 1);
      send("layout", { active: 0, displays: remaining });
      expect(remoteDesktopPhase()).toBe("connecting");
      send("frame", { width: 1280, height: 720, codec: "h264" });
      expect(remoteDesktopPhase()).toBe("connected");
      send("reconnecting");
      expect(remoteDesktopReconnecting()).toBe(true);
      expect(remoteDesktopPhase()).toBe("connecting");
      send("frame", { width: 1280, height: 720, codec: "h264" });
      expect(remoteDesktopPhase()).toBe("connected");
      expect(remoteDesktopReconnecting()).toBe(false);
      const forwarded: string[] = [];
      installBackendConnection({ ...conn, kind: "mesh", async invoke(name) { forwarded.push(name); return {}; } });
      send("preparePaste", { id: 3 });
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(messages[messages.length - 1]).toEqual({ type: "pasteReady", id: 3, ok: false });
      send("error", { code: "no_first_frame" });
      expect(forwarded.filter(name => name.startsWith("remote_desktop_"))).toEqual([]);
      expect(remoteDesktopPhase()).toBe("error");
      expect(remoteDesktopOpen()).toBe(true);
      expect(remoteDesktopSessionId()).toBeNull();
      expect(remoteDesktopViewerUrl()).toBeNull();
      expect(calls.filter(name => name === "remote_desktop_local_viewer_close").length).toBe(1);
      send("frame", { width: 800, height: 600 });
      expect(remoteDesktopPhase()).toBe("error");
    } finally {
      installBackendConnection(conn);
      setRemoteDesktopResolution("1080p");
      installRemoteDesktopWebViewBridge(previous);
      await closeRemoteDesktop();
    }
  });

  test("sends only controller-local file intents and clears progress on disconnect", async () => {
    const commands: string[] = [];
    const viewerId = "viewer-files";
    installBackendConnection({
      kind: "native", state: () => "connected", error: () => "", lastSeq: () => 0,
      async ready() { return { version: "2.0.0", platform: "macos", dataDir: "/tmp" }; },
      async invoke<T>(name: string, args?: Record<string, unknown>): Promise<T> {
        if (name === "remote_desktop_local_viewer_open") return {
          viewerId, sessionId: "files", viewerUrl: "http://127.0.0.1:50010/#" + "a".repeat(64),
          transportMode: "glass_link", routeTier: "direct_lan", codec: "h264", supportsFileTransfer: true,
        } as T;
        if (name === "remote_desktop_local_transfer") {
          const req = args?.request as { viewerId: string; operation: { action: string } };
          expect(req.viewerId).toBe(viewerId);
          const action = req.operation.action;
          expect(req.operation).toEqual({ action });
          commands.push(action);
          return {
            phase: action === "pause" ? "paused" : action === "status" ? "completed" : "transferring",
            name: "数据.zip", totalBytes: 3500000, transferredBytes: action === "status" ? 3500000 : 400,
          } as T;
        }
        return { closed: true } as T;
      },
      subscribe: () => () => undefined,
    });
    try {
      await openRemoteDesktop("dev-remote-1", "Host");
      receiveRemoteDesktopViewerEvent(JSON.stringify({ port: "50010", type: "frame", width: 1280, height: 720 }));
      expect(desktopFileEndpoint()).toEqual({ viewerId });
      await startDesktopTransfer("receive");
      await startDesktopTransfer("receive");
      await controlDesktopTransfer("pause");
      expect(desktopFileStatus()?.phase).toBe("paused");
      await controlDesktopTransfer("resume");
      await controlDesktopTransfer("status");
      expect(desktopFileStatus()?.phase).toBe("completed");
      expect(commands).toEqual(["receive", "pause", "resume", "status"]);
      await closeRemoteDesktop();
      expect(desktopFileEndpoint()).toBeNull();
      expect(desktopFileStatus()).toBeNull();
      await openRemoteDesktop("dev-remote-1", "Host", { viewOnly: true });
      expect(desktopFileEndpoint()).toBeNull();
      await startDesktopTransfer("receive");
      expect(commands.length).toBe(4);
    } finally {
      await closeRemoteDesktop();
    }
  });

  test("keeps file progress and controls while the same viewer reconnects", async () => {
    const actions: string[] = [];
    bindDesktopFiles({
      tunnelId: 80, sessionId: "rd-resume",
      files: {
        async pick() { return "note.txt"; },
        async discard() {},
        async share() { return false; },
        async dispatch(_, __, ___, intent) {
          actions.push(intent.action);
          return {
            phase: intent.action === "pause" ? "paused" : intent.action === "cancel" ? "cancelled" : "transferring",
            name: "note.txt", transferredBytes: 200, totalBytes: 800, notice: "waiting_for_viewer",
          };
        },
      },
    });
    try {
      await startDesktopTransfer("file");
      expect(desktopTransferLabel(desktopFileStatus()!)).toBe(tr("shell.backend.reconnecting"));
      await controlDesktopTransfer("pause");
      expect(desktopTransferLabel(desktopFileStatus()!)).toBe(tr("remoteDesktop.files.paused", { name: "note.txt" }));
      await controlDesktopTransfer("resume");
      expect(desktopFileStatus()?.transferredBytes).toBe(200);
      expect(desktopTransferLabel(desktopFileStatus()!)).toBe(tr("shell.backend.reconnecting"));
      await controlDesktopTransfer("cancel");
      expect(desktopTransferLabel(desktopFileStatus()!)).toBe(tr("remoteDesktop.files.cancelled"));
      expect(actions).toEqual(["send", "pause", "resume", "cancel"]);
    } finally {
      bindDesktopFiles(null);
    }
  });

  test("a phone shares only completed selections and discards a stale picker after switching devices", async () => {
    const actions: string[] = [];
    const shared: string[] = [];
    const disposed: string[] = [];
    let pick: (name: string) => void = () => undefined;
    bindDesktopFiles({
      tunnelId: 81, sessionId: "rd-photo",
      files: {
        pick: () => new Promise<string>(resolve => { pick = resolve; }),
        async discard(_, name) { disposed.push(name); },
        async share(_, name) { shared.push(name); return true; },
        async dispatch(id, sessionId, selection, intent) {
          expect(id).toBe(81);
          expect(sessionId).toBe("rd-photo");
          expect(selection.length).toBe(36);
          actions.push(intent.action);
          return {
            phase: intent.action === "status" ? "completed" : "preparing",
            destinationPath: "/untrusted/phone/path",
            name: "photo.png", transferredBytes: 33, totalBytes: 33,
          };
        },
      },
    });
    try {
      await startDesktopTransfer("receive");
      expect(shared).toEqual([]);
      await controlDesktopTransfer("status");
      expect(shared).toEqual(["photo.png"]);
      expect(desktopFileStatus()?.destinationPath).toBeUndefined();
      expect(await revealDesktopTransfer()).toBe(false);
      dismissDesktopTransfer();
      const stale = startDesktopTransfer("photo");
      bindDesktopFiles({ viewerId: "another viewer" });
      pick("stale.png");
      await stale;
      expect(actions).toEqual(["receive", "status"]);
      expect(disposed).toEqual(["stale.png"]);
      expect(desktopFileStatus()).toBeNull();
    } finally {
      bindDesktopFiles(null);
    }
  });

  test("reveals only the saved local download and keeps picker paths off a replacement transport", async () => {
    const commands: string[] = [];
    const attempts: string[] = [];
    const local: BackendConnection = {
      kind: "native", state: () => "connected", error: () => "", lastSeq: () => 0,
      ready: async () => ({ version: "2.0.0", platform: "macos", dataDir: "/tmp" }),
      subscribe: () => () => undefined,
      async invoke(command) {
        commands.push(command);
        return {
          phase: "completed", name: "file.txt", totalBytes: 8, transferredBytes: 8,
          destinationPath: "/local/Downloads/file.txt",
        };
      },
    };
    installBackendConnection(local);
    bindDesktopFiles({ viewerId: "desktop" });
    try {
      await startDesktopTransfer("receive");
      expect(await revealDesktopTransfer()).toBe(true);
      installBackendConnection({ ...local, kind: "mesh", async invoke(command) { attempts.push(command); return {}; } });
      expect(await revealDesktopTransfer()).toBe(false);
      dismissDesktopTransfer();
      await startDesktopTransfer("receive");
      expect(desktopFileStatus()?.phase).toBe("failed");
      expect(commands).toEqual(["remote_desktop_local_transfer", "reveal_in_explorer"]);
      expect(attempts).toEqual([]);
    } finally {
      bindDesktopFiles(null);
    }
  });

  test("distinguishes local picker and share permission failures from a remote refusal", async () => {
    let remoteDenied = false;
    let dispatched = 0;
    const discarded: string[] = [];
    bindDesktopFiles({
      tunnelId: 83, sessionId: "rd-denied",
      files: {
        async pick() { throw new Error("permission_denied"); },
        async share() { throw new Error("permission_denied"); },
        async discard(_, name) { discarded.push(name); },
        async dispatch() {
          dispatched++;
          if (remoteDenied) throw new Error("permission_denied");
          return { phase: "completed", name: "selected.bin", transferredBytes: 8, totalBytes: 8 };
        },
      },
    });
    try {
      for (const kind of ["file", "photo"] as const) {
        await startDesktopTransfer(kind);
        expect(desktopTransferLabel(desktopFileStatus()!)).toBe(tr("remoteDesktop.files.pickerFailed"));
      }
      expect(dispatched).toBe(0);
      await startDesktopTransfer("receive");
      expect(desktopTransferLabel(desktopFileStatus()!)).toBe(tr("remoteDesktop.files.shareFailed"));
      expect(discarded).toEqual(["selected.bin"]);
      remoteDenied = true;
      await startDesktopTransfer("receive");
      expect(desktopTransferLabel(desktopFileStatus()!)).toBe(tr("remoteDesktop.files.denied"));
    } finally {
      bindDesktopFiles(null);
    }
  });

  test("a failed, dismissed or late phone share cleans up its own selection without touching a replacement", async () => {
    const discarded: string[] = [];
    let mode = "failed";
    let delayed: () => void = () => undefined;
    bindDesktopFiles({
      tunnelId: 83, sessionId: "rd-share",
      files: {
        async pick() { return null; },
        async discard(_, name) { discarded.push(name); },
        async share() {
          if (mode === "failed") throw new Error("transfer_share_unavailable");
          if (mode === "late") throw new Error("a stale file cannot be shared");
          return false;
        },
        async dispatch() {
          if (mode === "late") await new Promise<void>(resolve => { delayed = resolve; });
          return { phase: "completed", name: mode + ".bin", transferredBytes: 8, totalBytes: 8 };
        },
      },
    });
    try {
      await startDesktopTransfer("receive");
      expect(desktopFileStatus()?.phase).toBe("failed");
      mode = "dismissed";
      await startDesktopTransfer("receive");
      expect(desktopFileStatus()?.phase).toBe("cancelled");
      mode = "late";
      const pending = startDesktopTransfer("receive");
      bindDesktopFiles({ viewerId: "replacement" });
      delayed();
      await pending;
      expect(desktopFileStatus()).toBeNull();
      expect(discarded).toEqual(["failed.bin", "dismissed.bin", "late.bin"]);
    } finally {
      bindDesktopFiles(null);
    }
  });

  test("cancelling a phone download while its final receipt arrives never opens the share sheet", async () => {
    const discarded: string[] = [];
    const shared: string[] = [];
    bindDesktopFiles({
      tunnelId: 84, sessionId: "rd-cancel",
      files: {
        async pick() { return null; },
        async discard(_, name) { discarded.push(name); },
        async share(_, name) { shared.push(name); return true; },
        async dispatch(_tunnel, _session, _selection, intent) {
          return {
            phase: intent.action === "receive" ? "transferring" : "completed",
            name: "report.pdf", transferredBytes: 12, totalBytes: 12,
          };
        },
      },
    });
    try {
      await startDesktopTransfer("receive");
      await controlDesktopTransfer("cancel");
      expect(desktopFileStatus()?.phase).toBe("cancelled");
      expect(shared).toEqual([]);
      expect(discarded).toEqual(["report.pdf"]);
    } finally {
      bindDesktopFiles(null);
    }
  });

  test("theme injection script hides Moonlight sidebar and uses active OpenBitFun palette tokens", () => {
    const p = palette();
    const script = buildMoonlightThemeScript(p, {
      mouseMode: "follow",
      touchMode: "pointAndDrag",
      showStats: false,
    });
    expect(script).toContain("#sidebar-root");
    expect(script).toContain("display: none !important");
    expect(script).toContain(p.canvas);
    expect(script).toContain(p.surfaceElevated);
    expect(script).toContain("openbitfun-rd-theme");
    expect(script).toContain("pointAndDrag");
  });

  test("streams over host-hosted Moonlight-Web + Link TCP tunnel on mobile controllers (iOS / Android / HarmonyOS)", async () => {
    const backendCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const openedTunnels: Array<{ deviceId: string; port: number }> = [];
    const closedTunnels: number[] = [];
    const touchModes: RemoteDesktopTouchMode[] = [];
    let keyboardOpens = 0;

    const fakeConn: BackendConnection = {
      kind: "mesh",
      deviceId: "0123456789abcdef0123456789abcdef",
      state: () => "connected",
      error: () => "",
      lastSeq: () => 0,
      async ready() {
        return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
      },
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        backendCalls.push({ command, args: args ?? {} });
        if (command === "remote_desktop_open") {
          return {
            sessionId: "rd-mobile-1",
            transportMode: "sunshine_moonlight",
            sunshineBasePort: 47989,
            hostViewerPort: 47991,
            hostViewerPath: "/api/session-login?token=mobtok&redirect=%2Fstream.html%3FhostId%3D0%26appId%3D1%26dataTransport%3Dwebsocket",
            unlockedAutomatically: true,
            routeTier: "direct_wan",
            codec: "h264",
            chroma444: false,
            displays: [],
            capabilities: {
              supportsHostViewer: true,
              allowUnlockDevice: true,
              screenLocked: false,
            },
          } as T;
        }
        if (command === "remote_desktop_control") {
          return { ok: true, notice: "unlocked" } as T;
        }
        return { closed: true } as T;
      },
      subscribe() {
        return () => undefined;
      },
    };

    const mobilePort: ControllerPort = {
      kind: "native",
      remoteDesktopTunnel: {
        async open(targetDeviceId, remotePort) {
          openedTunnels.push({ deviceId: targetDeviceId, port: remotePort });
          return { tunnelId: 77, localPort: 54321 };
        },
        async close(tunnelId) {
          closedTunnels.push(tunnelId);
        },
      },
      restore: async () => null,
      requestCode: async () => ({ challengeId: "", email: "", codeLength: 8, retryAfterSeconds: 0, expiresAt: null }),
      verifyCode: async () => ({ accountId: "a", identity: null, deviceId: "phone-1" }),
      signOut: async () => undefined,
      listDevices: async () => [],
      connect: async () => {
        throw new Error("unused");
      },
    };

    const prevBridge = installRemoteDesktopWebViewBridge({
      reloadStream: () => undefined,
      setMouseMode: () => undefined,
      setTouchMode: mode => touchModes.push(mode),
      openKeyboard: () => {
        keyboardOpens += 1;
      },
      setShowStats: () => undefined,
      lockMouse: () => undefined,
      sendShortcut: () => undefined,
    });

    installBackendConnection(fakeConn);
    installControllerPort(mobilePort);
    try {
      await openRemoteDesktop("0123456789abcdef0123456789abcdef", "Studio Mac");
      expect(remoteDesktopPhase()).toBe("connected");
      expect(remoteDesktopDataTransport()).toBe("websocket");
      expect(remoteDesktopHostAllowUnlock()).toBe(true);
      expect(openedTunnels).toEqual([{ deviceId: "0123456789abcdef0123456789abcdef", port: 47991 }]);

      const openCall = backendCalls.find(c => c.command === "remote_desktop_open");
      expect((openCall?.args.request as Record<string, unknown>)?.hostViewer).toBe(true);

      const url = new URL(remoteDesktopViewerUrl() ?? "");
      expect(url.origin).toBe("http://127.0.0.1:54321");
      const inner = new URL(url.searchParams.get("redirect") ?? "", url.origin);
      expect(inner.searchParams.get("dataTransport")).toBe("websocket");

      setRemoteDesktopTouchMode("mouseRelative");
      openRemoteDesktopKeyboard();
      await unlockRemoteDesktop();
      expect(remoteDesktopTouchMode()).toBe("mouseRelative");
      expect(touchModes).toEqual(["mouseRelative"]);
      expect(keyboardOpens).toBe(1);
      expect(
        backendCalls.some(
          c =>
            c.command === "remote_desktop_control" &&
            ((c.args.request as Record<string, unknown>)?.control as Record<string, unknown>)?.action === "unlock",
        ),
      ).toBe(true);

      await closeRemoteDesktop();
      expect(closedTunnels).toEqual([77]);
      expect(backendCalls.some(c => c.command === "remote_desktop_close")).toBe(true);
      setRemoteDesktopTouchMode("pointAndDrag");
    } finally {
      installControllerPort(null);
      installRemoteDesktopWebViewBridge(prevBridge);
    }
  });

  test("browser and tunnel-free controllers cannot open or retry either desktop action", async () => {
    const previous = backendConnection();
    const calls: string[] = [];
    const local: BackendConnection = {
      kind: "native", state: () => "connected", error: () => "", lastSeq: () => 0,
      ready: async () => ({ version: "2.0.0", platform: "linux", dataDir: null }),
      subscribe: () => () => undefined,
      async invoke(command) { calls.push(command); return {}; },
    };
    installBackendConnection(local);
    installControllerPort(null);
    const stale = deviceMenuItems(mockNode()).filter(item => item.id.includes("-desktop-"));
    expect(stale.length).toBe(2);
    const noTunnel = { ...clipboardTestPort(), remoteDesktopTunnel: undefined };
    try {
      for (const [kind, port] of [
        ["websocket", { ...noTunnel, kind: "web" }],
        ["websocket", null], // direct served page
        ["mesh", null],
        ["native", noTunnel], // older native phone module
      ] as const) {
        installControllerPort(port);
        installBackendConnection({ ...local, kind });
        for (const isClient of [false, true]) {
          const items = deviceMenuItems(mockNode({ isClient }));
          const remote = items.find(item => item.id === "device-remote-desktop-dev-remote-1");
          expect(remote?.disabled).toBe(true);
          expect(remote?.hint).toBe(tr("remoteDesktop.error.desktopControllerRequired"));
          expect(remote?.onSelect).toBeUndefined();
          expect(items.some(item => item.id === "device-view-desktop-dev-remote-1")).toBe(false);
        }
        for (const item of stale) await item.onSelect?.();
        expect(remoteDesktopOpen()).toBe(false);
        expect(remoteDesktopViewerUrl()).toBeNull();
      }
      expect(calls).toEqual([]);
    } finally {
      installControllerPort(null);
      installBackendConnection(previous);
    }
  });

  test("manages local-only device unlock status, password save/wipe, and unlock error localization", async () => {
    let enabled = false;
    const fakeConn: BackendConnection = {
      kind: "native",
      state: () => "connected",
      error: () => "",
      lastSeq: () => 0,
      async ready() {
        return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
      },
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        if (command === "remote_desktop_unlock_status") {
          return {
            enabled,
            hasPassword: enabled,
            supported: true,
            helperReady: true,
            setupReason: null,
            username: "tester",
            platform: "macos",
            screenLocked: false,
          } as T;
        }
        if (command === "remote_desktop_set_unlock") {
          const req = (args?.request ?? {}) as { enabled?: boolean; password?: string | null };
          enabled = Boolean(req.enabled && req.password);
          return {
            enabled,
            hasPassword: enabled,
            supported: true,
            helperReady: true,
            setupReason: null,
            username: "tester",
            platform: "macos",
            screenLocked: false,
          } as T;
        }
        return {} as T;
      },
      subscribe() {
        return () => undefined;
      },
    };
    installControllerPort(null);
    installBackendConnection(fakeConn);

    await loadRemoteDesktopUnlockStatus();
    expect(remoteDesktopUnlockStatus()?.enabled).toBe(false);

    const saved = await saveRemoteDesktopUnlock({ enabled: true, password: "local-secret-password" });
    expect(saved.enabled).toBe(true);
    expect(saved.hasPassword).toBe(true);

    const cleared = await saveRemoteDesktopUnlock({ enabled: false });
    expect(cleared.enabled).toBe(false);
    expect(cleared.hasPassword).toBe(false);

    for (const code of [
      "unlock_status_unavailable",
      "unlock_password_required",
      "unlock_invalid_password",
      "unlock_macos_service_required",
      "unlock_macos_accessibility_required",
      "unlock_macos_screen_sharing_required",
      "unlock_windows_setup_required",
      "unlock_linux_loginctl_required",
      "unlock_invalid_username",
      "unlock_credential_unreadable",
      "unlock_reconfirmation_required",
      "unlock_not_confirmed",
      "unlock_auth_failed",
      "unlock_still_locked",
      "unlock_disabled",
    ]) {
      expect(formatRemoteDesktopError(new Error(code))).not.toContain(code);
    }
    const installErr = formatRemoteDesktopError(
      new Error("unlock_windows_install_failed: StartServiceW failed (code 5)"),
    );
    expect(installErr).toContain("StartServiceW failed");
    expect(installErr).not.toContain("unlock_windows_install_failed");
  });

  test("keeps login secrets on the exact native connection that returned a valid status", async () => {
    let calls = 0;
    let rejectPassword = false;
    const local: BackendConnection = {
      kind: "native", state: () => "connected", error: () => "", lastSeq: () => 0,
      subscribe: () => () => undefined,
      ready: async () => ({ version: "2.0.0", platform: "macos", dataDir: "/tmp" }),
      async invoke(command, args) {
        if (command === "remote_desktop_unlock_status") {
          calls++;
          return { enabled: false };
        }
        if (command === "remote_desktop_set_unlock") {
          calls++;
          if (rejectPassword) throw new Error("unlock_invalid_password: " + JSON.stringify(args));
          throw new Error("request failed " + JSON.stringify(args));
        }
        return {};
      },
    };
    const saveError = () => saveRemoteDesktopUnlock({ enabled: true, password: "unlock_test_secret" })
      .then(() => "unexpected success", error => error.message as string);
    installControllerPort(null);
    installBackendConnection(local);
    await loadRemoteDesktopUnlockStatus();
    expect(await saveError()).toBe("unlock_auth_failed");
    rejectPassword = true;
    expect(await saveError()).toBe("unlock_invalid_password");
    expect(calls).toBe(3);

    // A replacement process cannot inherit the password dialog from its predecessor.
    installBackendConnection({ ...local });
    expect(await saveError()).toBe("unlock_status_unavailable");
    for (const kind of ["websocket", "mesh"] as const) {
      const remote = { ...local, kind };
      installBackendConnection(remote);
      expect(await invokeLocalDesktopSetup(remote, "request_input").catch(e => e.message)).toBe("permission_request_unsupported");
      await loadRemoteDesktopUnlockStatus();
      expect(remoteDesktopUnlockStatus()).toBeNull();
      expect(await saveError()).toBe("unlock_unsupported_platform");
    }
    installBackendConnection(local);
    installControllerPort(clipboardTestPort());
    try {
      expect(await invokeLocalDesktopSetup(local, "request_screen").catch(e => e.message)).toBe("permission_request_unsupported");
      await loadRemoteDesktopUnlockStatus();
      expect(await saveError()).toBe("unlock_unsupported_platform");
      expect(calls).toBe(3);
    } finally {
      installControllerPort(null);
    }

    let finish: (value: unknown) => void = () => undefined;
    const slow = new Promise(resolve => { finish = resolve; });
    let first = true;
    installBackendConnection({ ...local, async invoke(command) {
      if (command !== "remote_desktop_unlock_status" || !first) return {};
      first = false;
      return slow;
    } });
    const oldRead = loadRemoteDesktopUnlockStatus();
    await loadRemoteDesktopUnlockStatus(); // malformed reply
    finish({ enabled: true });
    await oldRead;
    expect(remoteDesktopUnlockStatus()).toBeNull();
    expect(await saveError()).toBe("unlock_status_unavailable");

    // A late installer result cannot mark a replacement process as configured.
    const installer = new Promise(resolve => { finish = resolve; });
    installBackendConnection({ ...local, async invoke(command) {
      return command === "remote_desktop_set_unlock" ? installer : { enabled: false };
    } });
    await loadRemoteDesktopUnlockStatus();
    const oldSave = saveError();
    installBackendConnection(local);
    await loadRemoteDesktopUnlockStatus();
    finish({ enabled: true });
    expect(await oldSave).toBe("unlock_status_unavailable");
    expect(remoteDesktopUnlockStatus()?.enabled).toBe(false);
  });

  function clipboardTestPort(): ControllerPort {
    return {
      kind: "native",
      remoteDesktopTunnel: {
        open: async () => ({ tunnelId: 88, localPort: 54322 }),
        close: async () => undefined,
      },
      restore: async () => null,
      requestCode: async () => ({ challengeId: "", email: "", codeLength: 8, retryAfterSeconds: 0, expiresAt: null }),
      verifyCode: async () => ({ accountId: "a", identity: null, deviceId: "phone-1" }),
      signOut: async () => undefined,
      listDevices: async () => [],
      connect: async () => {
        throw new Error("unused");
      },
    };
  }

  test("the view-only device action never requests control or attaches a legacy viewer", async () => {
    for (const phone of [false, true]) {
      const opens: { viewOnly: boolean; enableClipboard: boolean; transportMode: string }[] = [];
      const closes: string[] = [];
      let tunnels = 0;
      installControllerPort(phone ? {
        ...clipboardTestPort(),
        remoteDesktopTunnel: {
          async open() { tunnels++; return { tunnelId: 1, localPort: 52001 }; },
          async close() {},
        },
      } : null);
      installBackendConnection({
        kind: phone ? "mesh" : "native", state: () => "connected", error: () => "", lastSeq: () => 0,
        deviceId: phone ? "dev-remote-1" : undefined,
        ready: async () => ({ version: "2.0.0", platform: "linux", dataDir: "/tmp" }),
        subscribe: () => () => undefined,
        async invoke(command, args) {
          if (command === (phone ? "remote_desktop_open" : "remote_desktop_local_viewer_open")) {
            opens.push((args?.request as { config: (typeof opens)[number] }).config);
            return {
              sessionId: "old-host", viewerId: "old-viewer", transportMode: "sunshine_moonlight",
              viewerUrl: "http://127.0.0.1:52001/", hostViewerPort: 48001, hostViewerPath: "/",
            };
          }
          if (command.endsWith("_close")) closes.push(command);
          return {};
        },
      });
      try {
        const items = deviceMenuItems(mockNode());
        expect(items.find(item => item.id === "device-remote-desktop-dev-remote-1")?.disabled).toBe(false);
        const view = items.find(item => item.id === "device-view-desktop-dev-remote-1")!;
        expect(view.disabled).toBe(false);
        await view.onSelect?.();
        expect(opens.length).toBe(1);
        expect(opens[0].viewOnly).toBe(true);
        expect(opens[0].enableClipboard).toBe(false);
        expect(opens[0].transportMode).toBe("glass_link");
        expect(remoteDesktopPhase()).toBe("error");
        expect(remoteDesktopError()).toBe(formatRemoteDesktopError("view_only_unsupported"));
        expect(remoteDesktopViewerUrl()).toBeNull();
        expect(closes).toEqual([phone ? "remote_desktop_close" : "remote_desktop_local_viewer_close"]);
        expect(tunnels).toBe(0);

        await openRemoteDesktop("dev-remote-1", "Host");
        expect(remoteDesktopPhase()).toBe("connected");
        // Selecting view-only for an active desktop must first tear down control.
        await view.onSelect?.();
        expect(opens.map(c => c.viewOnly)).toEqual([true, false, true]);
        expect(closes.length).toBe(3);
        expect(remoteDesktopViewerUrl()).toBeNull();
      } finally {
        await closeRemoteDesktop();
        installControllerPort(null);
      }
    }
  });

  test("phone retries and access changes never downgrade a captured fleet target to a direct call", async () => {
    const calls: string[] = [];
    const tunnels: string[] = [];
    let peer = "first";
    let fleet = true;
    const mobile = clipboardTestPort();
    installControllerPort({ ...mobile, remoteDesktopTunnel: {
      ...mobile.remoteDesktopTunnel!,
      async open(id) { tunnels.push(id); return { tunnelId: 1, localPort: 54322 }; },
    } });
    const backend: BackendConnection = {
      kind: "mesh", state: () => "connected", error: () => "", lastSeq: () => 0,
      get deviceId() { return peer; },
      fleet: () => fleet ? { protocol: 1, cursorState: {}, deviceId: peer } : null,
      ready: async () => ({ version: "2.0.0", platform: "linux", dataDir: null }),
      subscribe: () => () => undefined,
      async invoke(command, args) {
        const routed = command === "fleet_call" ? args?.request as { command: string; target: string } : null;
        if (!(routed?.command || command).startsWith("remote_desktop_")) return {};
        calls.push([peer, routed?.target || "direct", routed?.command || command].join("/"));
        return {
          sessionId: "rd-a", transportMode: "glass_link", hostViewerPort: 48011,
          hostViewerPath: "/#" + "c".repeat(64), capabilities: { supportsGlassLink: true },
        };
      },
    };
    installBackendConnection(backend);
    try {
      await openRemoteDesktop("local", "First");
      expect(calls).toEqual(["first/first/remote_desktop_open"]);
      peer = "replacement";
      fleet = false;
      installBackendConnection({ ...backend });
      await openRemoteDesktop("first", "First", { forceReconnect: true });
      expect(remoteDesktopPhase()).toBe("error");
      // Repeated retries on a plain connection must not erase the original guard.
      peer = "first";
      installBackendConnection({ ...backend });
      await openRemoteDesktop("first", "First", { viewOnly: true });
      expect(remoteDesktopPhase()).toBe("error");
      expect(calls).toEqual(["first/first/remote_desktop_open"]);
      expect(tunnels).toEqual(["first"]);
      fleet = true;
      peer = "second";
      installBackendConnection({ ...backend });
      await openRemoteDesktop("first", "First", { forceReconnect: true });
      expect(calls[1]).toBe("second/first/remote_desktop_open");
      expect(tunnels).toEqual(["first", "first"]);
    } finally {
      await closeRemoteDesktop();
      installControllerPort(null);
    }
  });

  test("phone pins direct menus and checks the live peer and cancellation after a pending handshake", async () => {
    const calls: string[] = [];
    const tunnels: string[] = [];
    const mobile = clipboardTestPort();
    installControllerPort({ ...mobile, remoteDesktopTunnel: {
      ...mobile.remoteDesktopTunnel!,
      async open(id) { tunnels.push(id); return { tunnelId: 1, localPort: 54322 }; },
    } });
    const peer = (deviceId?: string): BackendConnection => ({
      kind: "mesh", deviceId, fleet: () => null,
      state: () => "connected", error: () => "", lastSeq: () => 0,
      ready: async () => ({ version: "2.0.0", platform: "linux", dataDir: null }),
      subscribe: () => () => undefined,
      async invoke(command) {
        calls.push(deviceId + "/" + command);
        return {
          sessionId: "rd-a", transportMode: "glass_link", hostViewerPort: 48011,
          hostViewerPath: "/#" + "a".repeat(64), capabilities: { supportsGlassLink: true },
        };
      },
    });
    const first = peer("first");
    installBackendConnection(first);
    const action = deviceMenuItems(mockNode({ deviceId: "" })).find(i => i.id === "device-remote-desktop-local")!;
    try {
      // A menu computed on one plain peer cannot follow the active connection.
      for (const connection of [peer("second"), peer(), { ...first, state: () => "reconnecting" as const }]) {
        installBackendConnection(connection);
        await action.onSelect?.();
        expect(remoteDesktopPhase()).toBe("error");
        await closeRemoteDesktop();
      }
      for (const cancel of [false, true]) {
        let done!: () => void;
        const hello = new Promise<void>(resolve => { done = resolve; });
        installBackendConnection({ ...first, state: () => "connecting", ready: () => hello.then(first.ready) });
        const pending = openRemoteDesktop("first", "First");
        expect(remoteDesktopPhase()).toBe("connecting");
        if (cancel) await closeRemoteDesktop();
        installBackendConnection(cancel ? first : peer("second"));
        done();
        await pending;
        expect(remoteDesktopPhase()).toBe(cancel ? "idle" : "error");
        await closeRemoteDesktop();
      }
      expect(calls).toEqual([]);
      expect(tunnels).toEqual([]);
      // With an opening request already sent, a late response may retire its
      // own host session. It must never create a tunnel or close another host.
      for (const switched of [false, true]) {
        let release!: () => void;
        const reply = new Promise<void>(resolve => { release = resolve; });
        installBackendConnection({
          ...first,
          async invoke(command, args) {
            const result = first.invoke(command, args);
            if (command === "remote_desktop_open") await reply;
            return result;
          },
        });
        const opening = openRemoteDesktop("first", "First");
        expect(calls).toEqual(["first/remote_desktop_open"]);
        await closeRemoteDesktop();
        if (switched) installBackendConnection(peer("second"));
        release();
        await opening;
        expect(tunnels).toEqual([]);
        expect(calls).toEqual(switched
          ? ["first/remote_desktop_open"]
          : ["first/remote_desktop_open", "first/remote_desktop_close"]);
        calls.length = 0;
      }
      // A newly selected matching older peer is still supported.
      installBackendConnection(first);
      await action.onSelect?.();
      expect(calls).toEqual(["first/remote_desktop_open"]);
      expect(tunnels).toEqual(["first"]);
      installBackendConnection(peer("second"));
      await closeRemoteDesktop();
      expect(calls).toEqual(["first/remote_desktop_open"]);
    } finally {
      await closeRemoteDesktop();
      installControllerPort(null);
    }
  });

  test("phone file sessions stay on the original entry through failover and require an interactive negotiated tunnel", async () => {
    const openings: Array<[string, string | undefined]> = [];
    const closes: number[] = [];
    const routed: string[] = [];
    const unscoped: string[] = [];
    let files = true;
    const backend = (entry: string | null): BackendConnection => ({
      kind: "mesh", state: () => "connected", error: () => "", lastSeq: () => 0,
      ready: async () => ({ version: "2.0.0", platform: "ios", dataDir: "/tmp" }),
      fleet: () => entry ? { protocol: 1, cursorState: {}, deviceId: entry } : null,
      subscribe: () => () => undefined,
      async invoke(command, args) {
        if (command.startsWith("remote_desktop_")) unscoped.push(command);
        if (command !== "fleet_call") return {};
        const call = args?.request as { command: string; target: string };
        if (call.command.startsWith("remote_desktop_")) routed.push(call.command + "/" + call.target);
        if (call.command === "remote_desktop_open") return {
          sessionId: "rd-" + call.target, transportMode: "glass_link", hostViewerPort: 48011,
          hostViewerPath: "/#" + "d".repeat(64), routeTier: "direct_lan", codec: "h264",
          capabilities: { supportsGlassLink: true, ...(files ? { supportsFileTransfer: true } : {}) },
        };
        return { ok: true };
      },
    });
    const mobile: ControllerPort = {
      ...clipboardTestPort(),
      remoteDesktopTunnel: {
        async open(device, _port, session) {
          openings.push([device, session]);
          return { tunnelId: openings.length, localPort: 54322 };
        },
        async close(id) { closes.push(id); },
        files: {
          async pick() { return null; },
          async share() { return false; },
          async discard() {},
          async dispatch() { throw new Error("unexpected dispatch"); },
        },
      },
    };
    const clipboard = remoteDesktopClipboardSync();
    installBackendConnection(backend("first"));
    installControllerPort(mobile);
    const launcher = (visible: unknown, port = "54322") =>
      receiveRemoteDesktopViewerEvent(JSON.stringify({ port, type: "keyboardLauncher", visible }));
    try {
      await openRemoteDesktop("local", "Entry");
      expect(openings).toEqual([["first", "rd-first"]]);
      // An older viewer, stale WebView or malformed event must leave the toolbar entry in place.
      expect(remoteDesktopViewerKeyboardVisible()).toBe(false);
      launcher(true, "54321");
      launcher("yes");
      expect(remoteDesktopViewerKeyboardVisible()).toBe(false);
      launcher(true);
      expect(remoteDesktopViewerKeyboardVisible()).toBe(true);
      launcher(false);
      expect(remoteDesktopViewerKeyboardVisible()).toBe(false);
      launcher(true);
      expect(desktopFileEndpoint()).not.toBeNull();
      installBackendConnection(backend("next"));
      await toggleRemoteDesktopClipboardSync();
      await closeRemoteDesktop();
      expect(remoteDesktopViewerKeyboardVisible()).toBe(false);
      expect(routed).toEqual(["remote_desktop_open/first", "remote_desktop_control/first", "remote_desktop_close/first"]);
      await openRemoteDesktop("local", "Entry", { viewOnly: true });
      launcher(true);
      expect(remoteDesktopViewerKeyboardVisible()).toBe(false);
      expect(openings[1]).toEqual(["next", undefined]);
      expect(desktopFileEndpoint()).toBeNull();
      await closeRemoteDesktop();
      files = false;
      await openRemoteDesktop("local", "Entry");
      expect(openings[2]).toEqual(["next", undefined]);
      expect(desktopFileEndpoint()).toBeNull();
      installBackendConnection(backend(null));
      installControllerPort(clipboardTestPort());
      await closeRemoteDesktop();
      expect(unscoped).toEqual([]);
      expect(closes).toEqual([1, 2, 3]);
    } finally {
      await closeRemoteDesktop();
      if (remoteDesktopClipboardSync() !== clipboard) await toggleRemoteDesktopClipboardSync();
      installControllerPort(null);
    }
  });

  test("suspends phone clipboard reads while inactive and resumes in the foreground", async () => {
    const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
      platform: "android", width: 360, height: 800, host: { params: { watchClipboard: true } }, clock: {},
    });
    await app.waitFor("text:Primed");
    for (const state of ["inactive", "background"] as const) {
      await app.setLifecycle(state);
      await app.wait(1400);
      expect(app.texts()).toContain("Primed");
    }
    await app.setLifecycle("active");
    await app.wait(800);
    expect(app.texts()).toContain("Resumed polling");
  });

  test("requires a current phone clipboard receipt before paste even when Android silently returns empty", async () => {
    const device = "dev-remote-1";
    const sessionId = "mobile-paste";
    let local = "";
    let image = "";
    let seq = 8;
    let beforeReply = () => {};
    let hostImage = "";
    let hostOversize = false;
    let acceptWrite = false;
    const outgoing: string[] = [];
    const receipts: ViewerCommand[] = [];
    const shortcuts: RemoteDesktopShortcutId[] = [];
    const previous = installRemoteDesktopClipboardAdapter({
      readText: async () => local,
      readImagePngBase64: async () => image || null,
      writeText: async text => { local = text; },
      writeImagePngBase64: async value => { if (acceptWrite) { image = value; local = ""; } },
    });
    const prevBridge = installRemoteDesktopWebViewBridge({
      sendViewerCommand: m => receipts.push(m),
      reloadStream() {}, setMouseMode() {}, setShowStats() {}, lockMouse() {},
      sendShortcut: action => shortcuts.push(action),
    });
    installBackendConnection({
      kind: "native", state: () => "connected", error: () => "", lastSeq: () => 0,
      deviceId: device,
      async ready() { return { version: "2.0.0", platform: "android", dataDir: "/tmp" }; },
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        if (command === "remote_desktop_open") return {
          sessionId, transportMode: "glass_link", hostViewerPort: 48011, hostViewerPath: "/#" + "5".repeat(64),
          routeTier: "relayed_server", codec: "h264",
          capabilities: { supportsGlassLink: true, mobileClipboardLimits: { maxImageBytes: 4, maxTextUnits: 48 } },
        } as T;
        if (command === "remote_desktop_control") {
          const ctrl = (args?.request as { control: { action: string; sinceSeq: number; text: string } }).control;
          if (ctrl.action === "set_clipboard") {
            outgoing.push(ctrl.text);
            beforeReply();
            return { ok: true, clipboardSeq: ++seq } as T;
          }
          if (ctrl.action === "get_clipboard") return {
            ok: true, clipboardChanged: !!hostImage && ctrl.sinceSeq < seq,
            notice: hostOversize && ctrl.sinceSeq < seq ? "clipboard_too_large" : null,
            clipboardImagePngBase64: hostImage, clipboardSeq: seq,
          } as T;
          return { ok: true, clipboardSeq: seq } as T;
        }
        return { closed: true } as T;
      },
      subscribe: () => () => undefined,
    });
    installControllerPort(clipboardTestPort());
    const paste = async (id: number, ok: boolean) => {
      receiveRemoteDesktopViewerEvent(JSON.stringify({ port: "54322", type: "preparePaste", id }));
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(receipts.pop()).toEqual({ type: "pasteReady", id, ok });
    };
    try {
      if (!remoteDesktopClipboardSync()) await toggleRemoteDesktopClipboardSync();
      await openRemoteDesktop(device, "Test");
      receiveRemoteDesktopViewerEvent(JSON.stringify({ port: "54322", type: "frame", width: 1280, height: 720 }));
      await new Promise(resolve => setTimeout(resolve, 5));
      // No readable OS value at attach. Read access is later restored.
      local = "private before attach";
      await syncRemoteDesktopClipboardOnce(device, sessionId);
      expect(outgoing).toEqual([]);
      await paste(1, false);
      // An explicit shell menu action can send the baseline item. The page
      // alone cannot request this and must still wait for a paste receipt.
      sendRemoteDesktopShortcut("paste");
      // The viewer needs to arm cancellation before the first async read.
      expect(shortcuts).toEqual(["paste"]);
      await paste(10, true);
      expect(outgoing).toEqual(["private before attach"]);
      outgoing.length = 0;
      local = "fresh";
      await paste(2, true);
      local = "";
      await paste(3, false);
      sendRemoteDesktopShortcut("paste");
      await paste(11, false);
      expect(shortcuts).toEqual(["paste", "paste"]);
      // A selection change during native-to-WebView delivery must not
      // send an unrelated item, even if the latter is also readable.
      local = "chosen";
      sendRemoteDesktopShortcut("paste");
      local = "replaced";
      await paste(12, false);
      expect(outgoing).toEqual(["fresh"]);
      local = "first copy";
      beforeReply = () => { local = "newer copy"; };
      await paste(4, false);
      beforeReply = () => {};
      await paste(5, true);
      expect(outgoing).toEqual(["fresh", "first copy", "newer copy"]);
      hostImage = "aW1n";
      seq++;
      await paste(6, false);
      acceptWrite = true;
      await paste(7, true);
      expect(image).toBe(hostImage);
      // New unsupported host format (e.g. a file list) invalidates the receipt.
      hostImage = "";
      seq++;
      await paste(8, false);
      const sentCount = outgoing.length;
      image = "AQIDBAU="; // Five bytes. Four bytes also occupy eight encoded characters.
      await paste(15, false);
      local = "🙂".repeat(25);
      await paste(16, false);
      expect(outgoing.length).toBe(sentCount);
      local = "";
      image = "AQIDBA==";
      await paste(17, true);
      expect(outgoing.length).toBe(sentCount + 1);
      hostOversize = true;
      seq++;
      await paste(18, false);
      await paste(19, false);
      expect(image).toBe("AQIDBA==");
      local = "after large image";
      await paste(20, true);
      expect(outgoing.at(-1)).toBe(local);
      await toggleRemoteDesktopClipboardSync();
      await paste(9, true);
    } finally {
      await closeRemoteDesktop();
      if (!remoteDesktopClipboardSync()) await toggleRemoteDesktopClipboardSync();
      installControllerPort(null);
      installRemoteDesktopClipboardAdapter(previous);
      installRemoteDesktopWebViewBridge(prevBridge);
    }
  });

  test("never exports a pre-session phone clipboard after denial, retries failed writes and waits for sync confirmation", async () => {
    const device = "dev-remote-1";
    const sessionId = "mobile-v2";
    let denied = true;
    let failWrite = true;
    let writeAllowed = false;
    let local = "private before attach";
    let host = "private on host";
    let rev = 16;
    let toggleOk = false;
    const reads: number[] = [];
    const pushed: string[] = [];
    const previous = installRemoteDesktopClipboardAdapter({
      readText: async () => {
        if (denied) throw Object.assign(new Error("disabled"), { code: "ERR_ACCESS_DENIED" });
        return local;
      },
      writeText: async text => {
        if (failWrite) throw new Error("busy");
        // Android resolves a refused write as requested, without updating the clipboard.
        if (writeAllowed) local = text;
      },
    });
    installBackendConnection({
      kind: "native", state: () => "connected", error: () => "", lastSeq: () => 0,
      deviceId: device,
      async ready() { return { version: "2.0.0", platform: "ios", dataDir: "/tmp" }; },
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        if (command === "remote_desktop_open") return {
          sessionId, transportMode: "glass_link", hostViewerPort: 48011, hostViewerPath: "/#" + "c".repeat(64),
          routeTier: "relayed_server", codec: "h264", capabilities: { supportsGlassLink: true },
        } as T;
        if (command === "remote_desktop_control") {
          const ctrl = (args?.request as { control: { action: string; sinceSeq: number; text: string } }).control;
          if (ctrl.action === "set_clipboard_sync") return { ok: toggleOk } as T;
          if (ctrl.action === "clipboard_cursor") return { ok: true, clipboardSeq: rev } as T;
          if (ctrl.action === "get_clipboard") {
            reads.push(ctrl.sinceSeq);
            return { ok: true, clipboardChanged: ctrl.sinceSeq < rev, clipboardText: host, clipboardSeq: rev } as T;
          }
          if (ctrl.action === "set_clipboard") {
            pushed.push(ctrl.text);
            return { ok: true, clipboardSeq: ++rev } as T;
          }
        }
        return { closed: true } as T;
      },
      subscribe: () => () => undefined,
    });
    installControllerPort(clipboardTestPort());
    const sync = () => syncRemoteDesktopClipboardOnce(device, sessionId);
    try {
      if (!remoteDesktopClipboardSync()) await toggleRemoteDesktopClipboardSync();
      await openRemoteDesktop(device, "Test");
      receiveRemoteDesktopViewerEvent(JSON.stringify({ port: "54322", type: "frame", width: 1280, height: 720 }));
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(remoteDesktopClipboardSync()).toBe(false);
      denied = false;
      await toggleRemoteDesktopClipboardSync();
      expect(remoteDesktopClipboardSync()).toBe(false);
      toggleOk = true;
      await toggleRemoteDesktopClipboardSync();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(remoteDesktopClipboardSync()).toBe(true);
      expect(reads).toEqual([]);
      expect(local).toBe("private before attach");
      host = "new copy";
      rev++;
      expect(await sync()).toBe(false);
      failWrite = false;
      expect(await sync()).toBe(false);
      expect(local).toBe("private before attach");
      writeAllowed = true;
      expect(await sync()).toBe(true);
      expect(reads).toEqual([16, 16, 16]);
      expect(local).toBe("new copy");
      await sync();
      expect(pushed).toEqual([]);
      local = "控制端";
      await sync();
      expect(pushed).toEqual(["控制端"]);
      toggleOk = false;
      await toggleRemoteDesktopClipboardSync();
      expect(remoteDesktopClipboardSync()).toBe(true);
    } finally {
      await closeRemoteDesktop();
      if (!remoteDesktopClipboardSync()) await toggleRemoteDesktopClipboardSync();
      installControllerPort(null);
      installRemoteDesktopClipboardAdapter(previous);
    }
  });

  test("syncs UTF-8 text and PNG images bidirectionally on mobile and forwards desktop clipboard toggle", async () => {
    let localText = "来自控制端的中文内容";
    let localImage: string | null = null;
    let hostText: string | null = null;
    let hostImage: string | null = null;
    let hostSeq = 0;
    const setCalls: Array<{ text?: string | null; imagePngBase64?: string | null }> = [];
    const syncToggleCalls: boolean[] = [];

    const prevClipboard = installRemoteDesktopClipboardAdapter({
      readText: async () => localText,
      writeText: async text => {
        localText = text;
        localImage = null;
      },
      readImagePngBase64: async () => localImage,
      writeImagePngBase64: async b64 => {
        localText = "";
        localImage = b64;
      },
    });

    const fakeConn: BackendConnection = {
      kind: "native",
      deviceId: "dev-remote-1",
      state: () => "connected",
      error: () => "",
      lastSeq: () => 0,
      async ready() {
        return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
      },
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        if (command === "remote_desktop_open") {
          return {
            sessionId: "rd-clip",
            transportMode: "sunshine_moonlight",
            sunshineBasePort: 47989,
            hostViewerPort: 47991,
            hostViewerPath: "/api/session-login?token=t&redirect=%2Fstream.html%3FhostId%3D0%26appId%3D1",
            routeTier: "direct_lan",
            codec: "hevc",
            chroma444: false,
            displays: [],
            capabilities: { supportsHostViewer: true },
          } as T;
        }
        if (command === "remote_desktop_local_viewer_open") {
          return {
            viewerId: "rdv-clip",
            sessionId: "rd-clip-desktop",
            viewerUrl:
              "http://127.0.0.1:49999/api/session-login?token=t&redirect=%2Fstream.html%3FhostId%3D0%26appId%3D1",
            transportMode: "sunshine_moonlight",
            routeTier: "direct_lan",
            codec: "hevc",
            chroma444: false,
            displays: [],
            clipboardChannelConnected: true,
          } as T;
        }
        if (command === "remote_desktop_control") {
          const ctrl = (
            args?.request as {
              control?: {
                action?: string;
                text?: string | null;
                imagePngBase64?: string | null;
                sinceSeq?: number;
                enabled?: boolean;
              };
            }
          )?.control;
          if (ctrl?.action === "set_clipboard") {
            hostText = ctrl.text ?? null;
            hostImage = ctrl.imagePngBase64 ?? null;
            hostSeq += 1;
            setCalls.push({ text: hostText, imagePngBase64: hostImage });
            return { ok: true, clipboardSeq: hostSeq, clipboardChanged: false } as T;
          }
          if (ctrl?.action === "get_clipboard") {
            const changed = hostSeq > (ctrl.sinceSeq ?? 0);
            return {
              ok: true,
              clipboardSeq: hostSeq,
              clipboardChanged: changed,
              clipboardText: changed ? hostText : null,
              clipboardImagePngBase64: changed ? hostImage : null,
            } as T;
          }
          if (ctrl?.action === "set_clipboard_sync") {
            syncToggleCalls.push(Boolean(ctrl.enabled));
            return { ok: true } as T;
          }
        }
        return { closed: true } as T;
      },
      subscribe() {
        return () => undefined;
      },
    };

    const mobilePort = clipboardTestPort();

    installBackendConnection(fakeConn);
    installControllerPort(mobilePort);
    if (!remoteDesktopClipboardSync()) toggleRemoteDesktopClipboardSync();

    try {
      // 1. Mobile controller copies text before connecting -> pushed to host on connect.
      await openRemoteDesktop("dev-remote-1", "HP-PC");
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(hostText).toBe("来自控制端的中文内容");

      // 2. Host copies new text -> pulled into mobile controller's clipboard.
      hostText = "copied-on-remote-host-你好";
      hostImage = null;
      hostSeq += 1;
      await syncRemoteDesktopClipboardOnce("dev-remote-1", "rd-clip");
      expect(localText).toBe("copied-on-remote-host-你好");

      // 3. Subsequent tick must NOT echo remote text back.
      const countBefore = setCalls.length;
      await syncRemoteDesktopClipboardOnce("dev-remote-1", "rd-clip");
      expect(setCalls.length).toBe(countBefore);

      // 4. Host copies a PNG image -> pulled into mobile controller's image clipboard.
      hostText = null;
      hostImage = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
      hostSeq += 1;
      await syncRemoteDesktopClipboardOnce("dev-remote-1", "rd-clip");
      expect(localImage).toBe("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB");

      // 5. Mobile controller copies a new PNG image -> pushed cleanly to host.
      localText = "";
      localImage = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAC";
      await syncRemoteDesktopClipboardOnce("dev-remote-1", "rd-clip");
      expect(hostImage).toBe("iVBORw0KGgoAAAANSUhEUgAAAAIAAAAC");
      await closeRemoteDesktop();

      // 6. Desktop controller delegates text/image/file sync to Rust Link channel & forwards toggle.
      installControllerPort(null);
      const beforeDesktopSetCalls = setCalls.length;
      await openRemoteDesktop("dev-remote-1", "HP-PC");
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(setCalls.length).toBe(beforeDesktopSetCalls);
      await toggleRemoteDesktopClipboardSync();
      expect(syncToggleCalls).toEqual([false]);
      await toggleRemoteDesktopClipboardSync();
      expect(syncToggleCalls).toEqual([false, true]);
    } finally {
      await closeRemoteDesktop();
      installControllerPort(null);
      installRemoteDesktopClipboardAdapter(prevClipboard);
    }
  });

  test("shows the actual local destination and reveals the final non-overwriting filename on desktop", async () => {
    const app = await open("./fixtures/remoteDesktopTransferApp.tsx", { platform: "macos", width: 1080, height: 720 });
    const path = "/Volumes/Drive/Downloads/notes (2).pdf";
    await app.waitFor("id:rd-file-reveal");
    expect(app.texts()).toContain(path);
    await app.press("id:rd-file-reveal");
    await app.waitUntil(() => app.texts().includes("Revealed " + path));
    await app.press("id:rd-file-dismiss");
    expect(app.layout("id:remote-desktop-transfer")).toBeNull();
    await app.press("id:change-during-file-picker");
    await app.waitFor("id:rd-file-retry");
    expect(app.texts()).toContain("Picker closed safely");
    expect(app.texts()).not.toContain("Controller path forwarded");
  });

  test("phone file menu shows recoverable errors, bytes and percent with usable pause, resume and cancel controls", async () => {
    for (const options of [
      { platform: "ios", width: 375, height: 812, locale: "zh-CN" },
      { platform: "android", width: 320, height: 620, locale: "en-US", fontScale: 1.2 },
      { platform: "android", width: 770, height: 412, locale: "zh-TW" },
    ] as const) {
      const app = await open("./fixtures/remoteDesktopMobileApp.tsx", options);
      await app.waitFor("id:remote-desktop-controls-menu");
      await app.press("id:remote-desktop-controls-menu");
      await app.waitFor("id:rd-file-receive");
      await app.press("id:rd-file-receive");
      await app.waitFor("id:rd-file-retry");
      expect(app.texts().some(t => /复制|複製|[Cc]opy/.test(t))).toBe(true);
      await app.press("id:rd-file-retry");
      await app.waitFor("id:rd-file-progress");
      expect(app.texts().some(t => t.includes("notes.pdf"))).toBe(true);
      expect(app.texts().some(t => t.includes("25%") && t.includes(" / "))).toBe(true);
      const progress = app.layout("id:rd-file-progress")!;
      const pause = app.layout("id:rd-file-pause")!;
      const cancel = app.layout("id:rd-file-cancel")!;
      expect(progress.x + progress.width).toBeLessThanOrEqual(options.width);
      expect(pause.x + pause.width).toBeLessThanOrEqual(cancel.x);
      expect(cancel.x + cancel.width).toBeLessThanOrEqual(options.width);
      expect(progress.x + progress.width <= pause.x || progress.y >= pause.y + pause.height).toBe(true);
      await app.press("id:rd-file-pause");
      await app.waitUntil(() => app.texts().some(t => /已暂停|已暫停|Paused/.test(t)));
      await app.press("id:rd-file-pause");
      await app.waitUntil(() => !app.texts().some(t => /已暂停|已暫停|Paused/.test(t)));
      await app.press("id:rd-file-cancel");
      await app.waitFor("id:rd-file-dismiss");
      expect(app.layout("id:rd-file-progress")).toBeNull();
      await app.press("id:rd-file-dismiss");
      expect(app.layout("id:remote-desktop-transfer")).toBeNull();
    }
  });

  test("renders full-viewport mobile Remote Desktop overlay with keyboard and unlock actions on phone screens", async () => {
    const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
      width: 390,
      height: 844,
      platform: "ios",
    });
    await app.waitFor("remote-desktop-webview");

    const toolbar = app.layout("id:remote-desktop-toolbar");
    const webview = app.layout("remote-desktop-webview");
    expect(toolbar).not.toBeNull();
    expect(toolbar!.width).toBe(390);
    expect(webview).not.toBeNull();
    expect(webview!.width).toBe(390);
    expect(webview!.height).toBeGreaterThan(700);
    // A wide unlock label used to push the far-right disconnect control off screen.
    for (const width of [390, 320]) {
      await app.setViewport(width, 844);
      let right = 0;
      for (const key of ["unlock-button", "keyboard-button", "display-menu", "controls-menu", "disconnect"]) {
        const control = app.layout("id:remote-desktop-" + key);
        expect(control).not.toBeNull();
        expect(control!.x).toBeGreaterThanOrEqual(right);
        expect(control!.width).toBeGreaterThan(0);
        right = control!.x + control!.width;
        expect(right).toBeLessThanOrEqual(width);
      }
    }
  });

  test("keeps the relay notice inside the phone viewport above the stream", async () => {
    const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
      width: 320, height: 700, platform: "android", host: { params: { relayed: true } },
    });
    await app.waitFor("id:remote-desktop-relay-notice");
    for (const width of [320, 240, 700]) {
      await app.setViewport(width, width === 700 ? 320 : 700);
      const notice = app.layout("id:remote-desktop-relay-notice")!;
      const video = app.layout("remote-desktop-webview")!;
      expect(notice.x).toBeGreaterThan(0);
      expect(notice.x + notice.width).toBeLessThan(width);
      expect(notice.y + notice.height).toBeLessThanOrEqual(video.y);
    }
  });

  test("requires a supported control session and explicit confirmation to lock the host", async () => {
    for (const lockBusy of [true, false]) {
      const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
        width: 390, height: 844, platform: "android", host: { params: { canLock: true, lockBusy } },
      });
      await app.waitFor("id:remote-desktop-controls-menu");
      const show = async () => {
        await app.press("id:remote-desktop-controls-menu");
        await app.waitFor("id:rd-lock-and-disconnect");
        await app.press("id:rd-lock-and-disconnect");
        await app.waitFor("id:rd-lock-confirm");
      };
      await show();
      await app.press("id:rd-lock-cancel");
      await app.waitFor("text:Lock requests 0");
      await show();
      await app.press("id:rd-lock-confirm");
      await app.waitFor("text:Lock requests 1");
      await app.waitUntil(() => app.layout("id:rd-lock-confirm") === null);
      if (!lockBusy) await app.waitUntil(() => app.layout("remote-desktop-webview") === null);
      expect(Boolean(app.layout("remote-desktop-webview"))).toBe(lockBusy);
    }
    for (const config of [{ canLock: true, viewOnly: true }, { canLock: false, viewOnly: false }]) {
      const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
        width: 390, height: 844, platform: "android", host: { params: config },
      });
      await app.waitFor("id:remote-desktop-controls-menu");
      await app.press("id:remote-desktop-controls-menu");
      await app.waitFor("id:rd-view-only");
      expect(app.layout("id:rd-lock-and-disconnect")).toBeNull();
    }
  });

  test("enables tablet gestures only for a Windows host with native touch control", async () => {
    for (const [params, enabled] of [
      [{ touchHost: "windows", nativeTouch: true }, true],
      [{ touchHost: "windows", nativeTouch: true, viewOnly: true }, false],
      [{ touchHost: "windows" }, false],
      [{ touchHost: "linux", nativeTouch: true }, false],
    ] as const) {
      const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
        width: 390, height: 844, platform: "android", host: { params },
      });
      await app.waitFor("id:remote-desktop-controls-menu");
      await app.press("id:remote-desktop-controls-menu");
      await app.waitFor("id:rd-view-only");
      expect(Boolean(app.layout("id:rd-touch-tablet"))).toBe(enabled);
      if (enabled) {
        await app.press("id:rd-touch-tablet");
        await app.waitUntil(() => app.layout("id:rd-touch-tablet") === null);
      }
    }
  });

  test("keeps one keyboard entry and hides control actions on a locked view-only desktop", async () => {
    for (const viewOnly of [false, true]) {
      const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
        width: 390, height: 844, platform: "android",
        host: { params: { launcher: true, viewOnly } },
      });
      await app.waitFor("id:remote-desktop-controls-menu");
      expect(app.layout("id:remote-desktop-keyboard-button")).toBeNull();
      expect(Boolean(app.layout("id:remote-desktop-unlock-button"))).toBe(!viewOnly);
      expect(app.layout("id:remote-desktop-disconnect")).not.toBeNull();
      expect(Boolean(app.layout("id:remote-desktop-view-only"))).toBe(viewOnly);
    }
  });

  test("exposes native paste beside clipboard sync before file controls on a phone", async () => {
    const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
      width: 320, height: 700, platform: "android", host: { params: { relayed: true } },
    });
    await app.waitFor("id:remote-desktop-controls-menu");
    await app.press("id:remote-desktop-controls-menu");
    await app.waitFor("id:rd-key-paste");
    const sync = app.layout("id:rd-clipboard-sync")!;
    const paste = app.layout("id:rd-key-paste")!;
    const send = app.layout("id:rd-file-send")!;
    expect(sync.y + sync.height).toBeLessThanOrEqual(paste.y);
    expect(paste.y + paste.height).toBeLessThanOrEqual(send.y);
    expect(paste.y + paste.height).toBeLessThan(700);
  });

  test("shows the access mode and route on narrow phones without exposing remote input in view-only mode", async () => {
    const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
      width: 320, height: 700, platform: "android", host: { params: { viewOnly: true, relayed: true } },
    });
    await app.waitFor("id:remote-desktop-view-only");
    const badge = app.layout("id:remote-desktop-view-only")!;
    expect(badge.width).toBeGreaterThan(0);
    expect(badge.x + badge.width).toBeLessThanOrEqual(app.layout("id:remote-desktop-display-menu")!.x);
    await app.press("id:remote-desktop-controls-menu");
    await app.waitFor("id:rd-view-only");
    expect(app.texts().some(s => /Server Relay · View only|服务器中转 · 仅查看画面|伺服器中轉 · 僅檢視畫面/i.test(s))).toBe(true);
    expect(app.layout("id:rd-reconnect")).not.toBeNull();
    expect(app.layout("id:rd-show-stats")).not.toBeNull();
    for (const id of ["rd-clipboard-sync", "rd-file-send", "rd-key-paste"]) expect(app.layout("id:" + id)).toBeNull();
  });

  test("keeps Android landscape video at full scale while the viewer pans clear of the keyboard", async () => {
    const app = await open("./fixtures/remoteDesktopMobileApp.tsx", {
      width: 770,
      height: 412,
      platform: "android",
    });
    await app.waitFor("remote-desktop-webview");
    const initial = app.layout("remote-desktop-webview")!;
    await app.setKeyboardHeight(237);
    const raised = app.layout("remote-desktop-webview")!;
    expect(raised.height).toBe(initial.height);
    expect(raised.width).toBe(initial.width);
    await app.setKeyboardHeight(0);
    expect(app.layout("remote-desktop-webview")!.height).toBe(initial.height);
  });

  test("checks access passively and requests screen and input permission only on separate clicks", async () => {
    const app = await open("./fixtures/remoteUnlockSettingsApp.tsx", {
      width: 960, height: 760, platform: "macos",
    });
    await app.waitFor("id:remote-setup-recording");
    expect(app.layout("id:remote-setup-input")).toBeNull();
    await app.press("id:remote-setup-check");
    await app.waitFor("id:remote-setup-recording");
    await app.press("id:remote-setup-recording");
    await app.waitFor("id:remote-setup-input");
    expect(app.layout("id:remote-setup-recording")).toBeNull();
    await app.press("id:remote-setup-input");
    await app.waitFor("text:Screen capture and input checks passed.");
    expect(app.layout("id:remote-setup-input")).toBeNull();
    expect(app.layout("remote-unlock-password-modal")).toBeNull();
  });

  test("places Allow unlocking this device directly under Allow control and prompts for local-only password on enable", async () => {
    const app = await open("./fixtures/remoteUnlockSettingsApp.tsx", {
      width: 960,
      height: 760,
      platform: "macos",
    });
    await app.waitFor("remote-control-allowed");
    await app.waitFor("remote-unlock-allowed");

    const allowControlBox = app.layout("text:Allow other devices to control this device");
    const allowUnlockBox = app.layout("text:Allow unlocking this device");
    expect(allowControlBox).not.toBeNull();
    expect(allowUnlockBox).not.toBeNull();
    // Directly beneath "Allow other devices to control this device" with aligned label inset.
    expect(allowUnlockBox!.y).toBeGreaterThan(allowControlBox!.y);
    expect(Math.abs(allowUnlockBox!.x - allowControlBox!.x)).toBeLessThanOrEqual(1);

    // Turning ON opens the local-only password modal.
    await app.press("remote-unlock-allowed");
    await app.waitFor("remote-unlock-password-modal");
    await app.waitFor("text:Stored encrypted on this device only — never uploaded or synced to other devices.");

    await app.type("remote-unlock-password-input", "my-mac-password");
    await app.press("remote-unlock-submit");
    await app.waitFor("id:remote-unlock-change-password");

    // Once installed, granting Accessibility only needs a passive recheck.
    await app.waitFor("id:remote-unlock-refresh");
    expect(app.layout("id:remote-unlock-install-service")).toBeNull();
    await app.press("id:remote-unlock-refresh");
    await app.waitFor("text:Unable to check automatic unlock on this device. Refresh to try again.");
    expect(app.layout("remote-unlock-allowed")).toBeNull();
    expect(app.layout("remote-unlock-password-modal")).toBeNull();
    await app.press("id:remote-unlock-refresh");
    await app.waitFor("id:remote-unlock-change-password");
    expect(app.layout("id:remote-unlock-refresh")).toBeNull();

    // Turning OFF clears the local password and hides the "Change password" button.
    await app.press("remote-unlock-allowed");
    await app.waitUntil(() => app.layout("id:remote-unlock-change-password") === null);
  });

  test("upgrades a legacy unlock helper locally without collecting the saved login again", async () => {
    const app = await open("./fixtures/remoteUnlockSettingsApp.tsx", {
      width: 960, height: 760, platform: "windows",
    });
    await app.waitFor("id:remote-unlock-install-service");
    await app.press("id:remote-unlock-install-service");
    await app.waitUntil(() => app.layout("id:remote-unlock-install-service") === null);
    expect(app.layout("id:remote-unlock-password-modal")).toBeNull();
    expect(app.layout("id:remote-unlock-change-password")).not.toBeNull();
  });

  test("a suspended unlock can be cleared locally without installing a system service", async () => {
    const app = await open("./fixtures/remoteUnlockSettingsApp.tsx", {
      width: 960, height: 760, platform: "linux",
    });
    await app.waitFor("id:remote-unlock-clear-login");
    expect(app.layout("id:remote-unlock-install-service")).toBeNull();
    await app.press("id:remote-unlock-clear-login");
    await app.waitUntil(() => app.layout("id:remote-unlock-clear-login") === null);
    expect(app.layout("id:remote-unlock-password-modal")).toBeNull();
  });

  test("awaits prior close teardown before reopening so host Link ports never collide", async () => {
    const timeline: string[] = [];
    const closeGate: { release: (() => void) | null } = { release: null };
    const fakeConn: BackendConnection = {
      kind: "native",
      state: () => "connected",
      error: () => "",
      lastSeq: () => 0,
      async ready() {
        return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
      },
      async invoke<T>(command: string): Promise<T> {
        timeline.push(`start:${command}`);
        if (command === "remote_desktop_local_viewer_open") {
          timeline.push(`end:${command}`);
          return {
            viewerId: "rdv-seq",
            sessionId: "rd-seq",
            viewerUrl: "http://127.0.0.1:49999/api/session-login?token=t&redirect=%2Fstream.html%3FhostId%3D0%26appId%3D1",
            transportMode: "sunshine_moonlight",
            routeTier: "direct_lan",
            codec: "h264",
            chroma444: false,
            displays: [],
          } as T;
        }
        if (command === "remote_desktop_local_viewer_close") {
          await new Promise<void>(resolve => {
            closeGate.release = resolve;
          });
          timeline.push(`end:${command}`);
          return { closed: true } as T;
        }
        return {} as T;
      },
      subscribe() {
        return () => undefined;
      },
    };
    installControllerPort(null);
    installBackendConnection(fakeConn);

    await openRemoteDesktop("dev-remote-1", "HP-PC");
    const closePromise = closeRemoteDesktop();
    // Re-open immediately before the previous close RPC resolves.
    const reopenPromise = openRemoteDesktop("dev-remote-1", "HP-PC");
    await Promise.resolve();
    expect(timeline.filter(e => e === "start:remote_desktop_local_viewer_open").length).toBe(1);

    closeGate.release?.();
    await closePromise;
    await reopenPromise;
    expect(timeline).toEqual([
      "start:remote_desktop_local_viewer_open",
      "end:remote_desktop_local_viewer_open",
      "start:remote_desktop_local_viewer_close",
      "end:remote_desktop_local_viewer_close",
      "start:remote_desktop_local_viewer_open",
      "end:remote_desktop_local_viewer_open",
    ]);

    const finalClose = closeRemoteDesktop();
    closeGate.release?.();
    await finalClose;
  });

  test("enhances Moonlight-Web wheel scaling, reliable scroll channel, key repeat, extra keys, IME, and stuck-button release", () => {
    const script = buildMoonlightThemeScript(palette(), { mouseMode: "follow", showStats: false });
    // Scroll reliability & stationary MouseMoveAbsolute deduplication on WebRTC control stream.
    expect(script).toContain('packet.tag === "MouseScroll" || packet.tag === "MouseHorizontalScroll"');
    expect(script).toContain("origTrySendOn(ctrl.channel, packet)");
    expect(script).toContain('packet.tag === "MouseMoveAbsolute"');
    expect(script).toContain("ctrl.__obfLastAbs");
    // Cross-OS wheel scaling (DOM_DELTA_LINE, DOM_DELTA_PAGE, macOS discrete wheel -> 120 WHEEL_DELTA).
    expect(script).toContain("input.onMouseWheel = function (e)");
    expect(script).toContain("looksDiscreteWheel");
    expect(script).toContain("input.sendAccumulatedScroll(sx, sy)");
    // Key repeat on non-modifier keys in desktop mode + missing F13-F24 / NumpadEqual / OSLeft / Clear.
    expect(script).toContain("e.repeat && !MODIFIER_CODES[e.code]");
    expect(script).toContain("F13: 0x7c");
    expect(script).toContain("NumpadEqual: 0xbb");
    expect(script).toContain("OSLeft: 0x5b");
    expect(script).toContain("Clear: 0x90");
    // Unblock F11 & Ctrl+Shift+V, forward IME compositionend, and prevent stuck mouse buttons / browser nav.
    expect(script).toContain('e.code === "F11" || (e.ctrlKey && e.shiftKey && e.code === "KeyV")');
    expect(script).toContain('"compositionend"');
    expect(script).toContain("curInput.sendText(text)");
    expect(script).toContain("releaseAllMouseButtons");
    expect(script).toContain('"auxclick"');
    expect(script).toContain("overscroll-behavior: none !important;");
  });

  test("tracks remoteDesktopWindowFocused on focusChange and clears on close", () => {
    let fireFocus: ((focused: boolean) => void) | undefined;
    let fireClose: (() => void) | undefined;
    const prevDriver = installRemoteDesktopWindowDriver({
      open(_render, _options, events) {
        fireFocus = events.onFocusChange;
        fireClose = events.onClose;
        return {
          focus() {},
          show() {},
          close() {
            fireClose?.();
          },
          setTitle() {},
          titleBarLeft: () => 0,
          titleBarRight: () => 0,
          isFullscreen: () => false,
          toggleFullscreen() {},
        };
      },
    });
    const stop = startRemoteDesktopWindow({ force: true });
    try {
      expect(remoteDesktopWindowFocused()).toBe(false);
      void openRemoteDesktop("dev-remote-1", "HP-PC");
      fireFocus?.(true);
      expect(remoteDesktopWindowFocused()).toBe(true);
      fireFocus?.(false);
      expect(remoteDesktopWindowFocused()).toBe(false);
      fireFocus?.(true);
      expect(remoteDesktopWindowFocused()).toBe(true);
      fireClose?.();
      expect(remoteDesktopWindowFocused()).toBe(false);
    } finally {
      void closeRemoteDesktop();
      stop();
      installRemoteDesktopWindowDriver(prevDriver);
    }
  });

  test("copies a file or folder in Device A file manager and pastes directly into Device B over Fleet", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = [];
    const fakeConn: BackendConnection = {
      kind: "websocket",
      state: () => "connected",
      error: () => "",
      lastSeq: () => 0,
      fleet: () => ({
        protocol: 1,
        cursorState: {},
        deviceId: "entry-0",
      }),
      async ready() {
        return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
      },
      async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        calls.push({ command, args });
        if (command === "fleet_call") {
          const inner = args?.request as { command?: string; target?: string; args?: { request?: Record<string, unknown> } };
          if (inner?.command === "paste_files") {
            return { successCount: 1, failedFiles: [], directoryCount: 1 } as T;
          }
          if (inner?.command === "explorer_get_children") {
            return [] as T;
          }
        }
        return { successCount: 1, failedFiles: [], directoryCount: 0 } as T;
      },
      subscribe() {
        return () => undefined;
      },
    };

    const prevNavigator = fleetNavigator();
    const prevWorkspaces = workspaces();
    const prevDevice = deviceContext();
    const prevWorkspaceId = activeWorkspaceId();
    installBackendConnection(fakeConn);
    workspaceFileClipboard.set(null);

    try {
      const noActions = {
        newSession: { allowed: true },
        openWorkspace: { allowed: true },
        createWorkspace: { allowed: true },
        terminal: { allowed: true },
        rename: { allowed: true },
        remove: { allowed: false },
      };
      fleetNavigator.set({
        revision: 1,
        full: true,
        removedDeviceIds: [],
        devices: [
          {
            deviceId: "device-a",
            name: "Mac Studio",
            state: "online",
            isClientDevice: false,
            hostKind: "desktop",
            asOfMs: Date.now(),
            fleetProtocol: 1,
            actions: noActions,
            sessionsTruncated: false,
            workspaces: [
              {
                workspaceId: "ws-a",
                deviceId: "device-a",
                name: "ProjA",
                rootPath: "/Users/bob/ProjA",
                kind: "normal",
                isHostCurrent: true,
                sessionTotal: 0,
                hasMore: false,
                sessions: [],
              },
            ],
            hostCapabilities: ["workspace_clipboard_paste_v1"],
            version: "2.0.0",
          },
          {
            deviceId: "device-b",
            name: "HP-PC",
            state: "online",
            isClientDevice: false,
            hostKind: "desktop",
            asOfMs: Date.now(),
            fleetProtocol: 1,
            actions: noActions,
            sessionsTruncated: false,
            workspaces: [
              {
                workspaceId: "ws-b",
                deviceId: "device-b",
                name: "ProjB",
                rootPath: "C:\\Users\\bob\\ProjB",
                kind: "normal",
                isHostCurrent: true,
                sessionTotal: 0,
                hasMore: false,
                sessions: [],
              },
            ],
            hostCapabilities: ["workspace_clipboard_paste_v1"],
            version: "2.0.0",
          },
        ],
        totals: { running: 0, waiting: 0, unread: 0 },
      });
      workspaces.set([
        { id: "ws-a", name: "ProjA", rootPath: "/Users/bob/ProjA", workspaceKind: "normal", deviceId: "device-a" },
        { id: "ws-b", name: "ProjB", rootPath: "C:\\Users\\bob\\ProjB", workspaceKind: "normal", deviceId: "device-b" },
      ]);

      // 1. Copy a folder on Device A.
      await selectWorkspace("ws-a", { deviceId: "device-a", loadSessions: false });
      expect(canPasteFiles()).toBe(false);
      copyWorkspacePath("/Users/bob/ProjA/docs");
      expect(canPasteFiles()).toBe(true);
      expect(workspaceFileClipboard()?.sourceDeviceId).toBe("device-a");
      expect(workspaceFileClipboard()?.sourceWorkspaceId).toBe("ws-a");
      expect(workspaceFileClipboard()?.paths).toEqual(["/Users/bob/ProjA/docs"]);

      // 2. Switch to Device B's workspace — clipboard must persist across device switch.
      await selectWorkspace("ws-b", { deviceId: "device-b", loadSessions: false });
      expect(canPasteFiles()).toBe(true);

      // 3. Paste into Device B — routed via fleet_call to device-b with sourceDeviceId=device-a.
      await pasteFromClipboard("C:\\Users\\bob\\ProjB");
      const pasteCall = calls.find(c => {
        if (c.command !== "fleet_call") return false;
        const req = c.args?.request as { command?: string } | undefined;
        return req?.command === "paste_files";
      });
      expect(pasteCall).toBeDefined();
      const fleetReq = pasteCall!.args!.request as {
        target: string;
        command: string;
        args: { request: Record<string, unknown> };
      };
      expect(fleetReq.target).toBe("device-b");
      expect(fleetReq.args.request.workspaceId).toBe("ws-b");
      expect(fleetReq.args.request.targetDirectory).toBe("C:\\Users\\bob\\ProjB");
      expect(fleetReq.args.request.sourcePaths).toEqual(["/Users/bob/ProjA/docs"]);
      expect(fleetReq.args.request.sourceDeviceId).toBe("device-a");
      expect(fleetReq.args.request.sourceWorkspaceId).toBe("ws-a");
    } finally {
      workspaceFileClipboard.set(null);
      fleetNavigator.set(prevNavigator);
      workspaces.set(prevWorkspaces);
      if (prevWorkspaceId) {
        await selectWorkspace(prevWorkspaceId, { deviceId: prevDevice, loadSessions: false });
      }
    }
  });
});

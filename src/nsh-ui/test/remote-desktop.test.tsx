// Focused UI contract tests for Remote Desktop menu placement, store lifecycle, and error mapping.

import { describe, expect, open, test } from "nsh/test";
import { layout, palette } from "../src/theme";
import type { BackendConnection } from "../src/backendConnection";
import { installBackendConnection } from "../src/bridge";
import { installControllerPort, type ControllerPort } from "../src/controller/controllerPort";
import { deviceMenuItems } from "../src/deviceActions";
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
  remoteDesktopPhase,
  remoteDesktopResolution,
  remoteDesktopRouteTier,
  remoteDesktopShowStats,
  remoteDesktopTouchMode,
  remoteDesktopUnlockStatus,
  remoteDesktopViewerUrl,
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
    const items = deviceMenuItems(mockNode());
    const sshIdx = items.findIndex(item => item.id === "device-ssh-dev-remote-1");
    const rdIdx = items.findIndex(item => item.id === "device-remote-desktop-dev-remote-1");
    expect(sshIdx).toBeGreaterThanOrEqual(0);
    expect(rdIdx).toBe(sshIdx + 1);
    expect(items[rdIdx]?.disabled).toBe(false);

    const localItems = deviceMenuItems(mockNode({ deviceId: "dev-local", isClient: true }));
    const localRd = localItems.find(item => item.id === "device-remote-desktop-dev-local");
    expect(localRd?.disabled).toBe(true);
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

  test("rewrites stream resolution, FPS, bitrate, and language with 1080p/15fps/4Mbps defaults", () => {
    expect(remoteDesktopResolution()).toBe("1080p");
    expect(remoteDesktopFps()).toBe(15);
    expect(remoteDesktopBitrateKbps()).toBe(4000);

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
      setRemoteDesktopBitrateKbps(8000);
      expect(remoteDesktopResolution()).toBe("1440p");
      expect(remoteDesktopFps()).toBe(60);
      expect(remoteDesktopBitrateKbps()).toBe(8000);
      expect(reloads.length).toBe(3);
      expect(reloads[0]?.resolution).toBe("1440p");
      expect(reloads[1]?.fps).toBe(60);
      expect(reloads[2]?.bitrateKbps).toBe(8000);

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
      setRemoteDesktopFps(15);
      setRemoteDesktopBitrateKbps(4000);
      setRemoteDesktopMouseMode("follow");
      toggleRemoteDesktopStats();
      await closeRemoteDesktop();
    } finally {
      installRemoteDesktopWebViewBridge(prevBridge);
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

  test("degrades cleanly on browser web controllers without native TCP tunnel", async () => {
    const webPort: ControllerPort = {
      kind: "web",
      restore: async () => null,
      requestCode: async () => ({ challengeId: "", email: "", codeLength: 8, retryAfterSeconds: 0, expiresAt: null }),
      verifyCode: async () => ({ accountId: "a", identity: null, deviceId: "web-1" }),
      signOut: async () => undefined,
      listDevices: async () => [],
      connect: async () => {
        throw new Error("unused");
      },
    };
    installControllerPort(webPort);
    try {
      await openRemoteDesktop("dev-remote-1", "Studio Mac");
      expect(remoteDesktopPhase()).toBe("error");
      expect(remoteDesktopError()).toBeTruthy();
      await closeRemoteDesktop();
    } finally {
      installControllerPort(null);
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
      "unlock_password_required",
      "unlock_invalid_password",
      "unlock_macos_service_required",
      "unlock_macos_accessibility_required",
      "unlock_macos_screen_sharing_required",
      "unlock_windows_setup_required",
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

    const mobilePort: ControllerPort = {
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
      toggleRemoteDesktopClipboardSync();
      expect(syncToggleCalls).toEqual([false]);
      toggleRemoteDesktopClipboardSync();
      expect(syncToggleCalls).toEqual([false, true]);
    } finally {
      await closeRemoteDesktop();
      installControllerPort(null);
      installRemoteDesktopClipboardAdapter(prevClipboard);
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
    const kbBtn = app.layout("id:remote-desktop-keyboard-button");
    const unlockBtn = app.layout("id:remote-desktop-unlock-button");
    expect(toolbar).not.toBeNull();
    expect(toolbar!.width).toBe(390);
    expect(webview).not.toBeNull();
    expect(webview!.width).toBe(390);
    expect(webview!.height).toBeGreaterThan(700);
    expect(kbBtn).not.toBeNull();
    expect(unlockBtn).not.toBeNull();
    // Controls must stay cleanly inside the 390px phone viewport without horizontal clipping.
    expect(kbBtn!.x + kbBtn!.width).toBeLessThanOrEqual(390);
    expect(unlockBtn!.x + unlockBtn!.width).toBeLessThanOrEqual(390);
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

    // Turning OFF clears the local password and hides the "Change password" button.
    await app.press("remote-unlock-allowed");
    await app.waitUntil(() => app.layout("id:remote-unlock-change-password") === null);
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

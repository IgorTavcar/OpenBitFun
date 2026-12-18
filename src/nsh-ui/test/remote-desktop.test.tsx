// Focused UI contract tests for Remote Desktop menu placement, store lifecycle, and error mapping.

import { describe, expect, open, test } from "nsh/test";
import { layout, palette } from "../src/theme";
import type { BackendConnection } from "../src/backendConnection";
import { installBackendConnection } from "../src/bridge";
import { deviceMenuItems } from "../src/deviceActions";
import type { DeviceTreeNode } from "../src/deviceTree";
import {
  applyStreamPreferencesToViewerUrl,
  closeRemoteDesktop,
  formatRemoteDesktopError,
  installRemoteDesktopWebViewBridge,
  lockRemoteDesktopMouse,
  openRemoteDesktop,
  remoteDesktopCodec,
  remoteDesktopDisplays,
  remoteDesktopMouseMode,
  remoteDesktopNativeWindowAvailable,
  remoteDesktopOpen,
  remoteDesktopPhase,
  remoteDesktopResolution,
  remoteDesktopRouteTier,
  remoteDesktopShowStats,
  remoteDesktopViewerUrl,
  sendRemoteDesktopShortcut,
  setRemoteDesktopMouseMode,
  setRemoteDesktopResolution,
  toggleRemoteDesktopStats,
  type RemoteDesktopMouseMode,
  type RemoteDesktopShortcutId,
  type RemoteDesktopStreamPreferences,
} from "../src/remoteDesktopStore";
import {
  installRemoteDesktopWindowDriver,
  REMOTE_DESKTOP_WINDOW_ID,
  startRemoteDesktopWindow,
} from "../src/remoteDesktopWindow";
import { buildMoonlightThemeScript } from "../src/ui/RemoteDesktopOverlay";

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
      formatRemoteDesktopError(new Error("remote_desktop_upgrade_required: old")),
    ).not.toContain("remote_desktop_upgrade_required");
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

  test("rewrites stream resolution and language in session-login URLs while leaving FPS/bitrate automatic", () => {
    const base =
      "http://127.0.0.1:51234/api/session-login?token=abc&redirect=%2Fstream.html%3FhostId%3D7%26appId%3D9%26bitrate%3D15000%26fps%3D60";
    const rewritten = applyStreamPreferencesToViewerUrl(base, {
      resolution: "1440p",
      language: "zh-CN",
    });
    const outer = new URL(rewritten);
    expect(outer.searchParams.get("token")).toBe("abc");
    const inner = new URL(outer.searchParams.get("redirect") ?? "", outer.origin);
    expect(inner.pathname).toBe("/stream.html");
    expect(inner.searchParams.get("hostId")).toBe("7");
    expect(inner.searchParams.get("appId")).toBe("9");
    expect(inner.searchParams.get("videoSize")).toBe("1440p");
    expect(inner.searchParams.get("fps")).toBeNull();
    expect(inner.searchParams.get("bitrate")).toBeNull();
    expect(inner.searchParams.get("language")).toBe("zh-CN");

    const fit = applyStreamPreferencesToViewerUrl(base, {
      resolution: "window",
      language: "en",
    });
    const fitInner = new URL(new URL(fit).searchParams.get("redirect") ?? "", "http://127.0.0.1:51234");
    expect(fitInner.searchParams.get("videoSize")).toBe("native");
  });

  test("dispatches live resolution, mouse mode, stats, lock, and shortcut commands to the WebView bridge", async () => {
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
      expect(remoteDesktopResolution()).toBe("1440p");
      expect(reloads.length).toBe(1);
      expect(reloads[0]?.resolution).toBe("1440p");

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
      setRemoteDesktopMouseMode("follow");
      toggleRemoteDesktopStats();
      await closeRemoteDesktop();
    } finally {
      installRemoteDesktopWebViewBridge(prevBridge);
    }
  });

  test("theme injection script hides Moonlight sidebar and uses active OpenBitFun palette tokens", () => {
    const p = palette();
    const script = buildMoonlightThemeScript(p, { mouseMode: "follow", showStats: false });
    expect(script).toContain("#sidebar-root");
    expect(script).toContain("display: none !important");
    expect(script).toContain(p.canvas);
    expect(script).toContain(p.surfaceElevated);
    expect(script).toContain("openbitfun-rd-theme");
  });
});

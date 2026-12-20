// Headless harness verifying standalone Remote Desktop native window geometry and state isolation.
import { host, mount, signal, View, type JSX } from "nsh";
import type { BackendConnection } from "../../src/backendConnection";
import { installBackendConnection } from "../../src/bridge";
import { openRemoteDesktop } from "../../src/remoteDesktopStore";
import { installRemoteDesktopWindowDriver, startRemoteDesktopWindow } from "../../src/remoteDesktopWindow";
import { RemoteDesktopHostBanner, RemoteDesktopOverlay } from "../../src/ui/RemoteDesktopOverlay";

const renderedWindow = signal<JSX.Element | null>(null);

const fakeConn: BackendConnection = {
  kind: "native",
  state: () => "connected",
  error: () => "",
  lastSeq: () => 0,
  async ready() {
    return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
  },
  async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    if (command === "remote_desktop_local_viewer_open") {
      const config = (args?.request as { config: { viewOnly: boolean } }).config;
      if (host.params.controlError && !config.viewOnly) throw new Error(String(host.params.controlError));
      return {
        viewerId: "rdv-harness",
        sessionId: "rd-harness",
        viewerUrl: config.viewOnly ? "http://127.0.0.1:49998/#" + "a".repeat(64)
          : "http://127.0.0.1:49998/api/session-login?token=harness&redirect=%2Fstream.html%3FhostId%3D0%26appId%3D1",
        transportMode: config.viewOnly ? "glass_link" : "sunshine_moonlight",
        routeTier: "direct_lan",
        codec: "h264",
        chroma444: false,
        activeDisplay: {
          id: "0:0",
          name: "LP-PC Display",
          width: 1920,
          height: 1080,
          scaleFactor: 1,
          refreshHz: 60,
          isPrimary: true,
          isVirtual: false,
          originX: 0,
          originY: 0,
        },
        displays: [
          {
            id: "0:0",
            name: "LP-PC Display",
            width: 1920,
            height: 1080,
            scaleFactor: 1,
            refreshHz: 60,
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

installRemoteDesktopWindowDriver({
  open(render) {
    renderedWindow.set(render());
    return {
      focus: () => undefined,
      show: () => undefined,
      close: () => renderedWindow.set(null),
      setTitle: () => undefined,
      titleBarLeft: () => 78,
      titleBarRight: () => 0,
      isFullscreen: () => false,
      toggleFullscreen: () => undefined,
    };
  },
});

function RemoteDesktopWindowHarness() {
  startRemoteDesktopWindow({ force: true });
  void openRemoteDesktop("dev-win-1", "LP-PC");
  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
      <RemoteDesktopOverlay />
      <RemoteDesktopHostBanner />
      <If when={renderedWindow()}>
        {win => (
          <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
            {win()}
          </View>
        )}
      </If>
    </View>
  );
}

mount(RemoteDesktopWindowHarness);

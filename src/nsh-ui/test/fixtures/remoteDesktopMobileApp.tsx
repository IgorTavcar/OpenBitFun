// Headless harness verifying mobile Remote Desktop full-viewport overlay on phone screens
// (shared across iOS, Android, and HarmonyOS).
import { mount, View } from "nsh";
import type { BackendConnection } from "../../src/backendConnection";
import { installBackendConnection } from "../../src/bridge";
import { installControllerPort, type ControllerPort } from "../../src/controller/controllerPort";
import { installRemoteDesktopClipboardAdapter, openRemoteDesktop } from "../../src/remoteDesktopStore";
import { compactLayout, layout } from "../../src/theme";
import { RemoteDesktopOverlay } from "../../src/ui/RemoteDesktopOverlay";

const fakeConn: BackendConnection = {
  kind: "mesh",
  state: () => "connected",
  error: () => "",
  lastSeq: () => 0,
  async ready() {
    return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
  },
  async invoke<T>(command: string): Promise<T> {
    if (command === "remote_desktop_open") {
      return {
        sessionId: "rd-mobile-harness",
        transportMode: "sunshine_moonlight",
        sunshineBasePort: 47989,
        hostViewerPort: 47991,
        hostViewerPath: "/api/session-login?token=m&redirect=%2Fstream.html%3FhostId%3D0%26appId%3D1%26dataTransport%3Dwebsocket",
        unlockedAutomatically: false,
        routeTier: "direct_lan",
        codec: "h264",
        chroma444: false,
        displays: [],
        capabilities: {
          supportsHostViewer: true,
          allowUnlockDevice: true,
          screenLocked: true,
        },
      } as T;
    }
    return { ok: true, closed: true } as T;
  },
  subscribe() {
    return () => undefined;
  },
};

const mobilePort: ControllerPort = {
  kind: "native",
  remoteDesktopTunnel: {
    async open() {
      return { tunnelId: 12, localPort: 54001 };
    },
    async close() {},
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
installRemoteDesktopClipboardAdapter({
  readText: async () => "",
  writeText: async () => undefined,
  readImagePngBase64: async () => null,
  writeImagePngBase64: async () => undefined,
});

function RemoteDesktopMobileHarness() {
  void openRemoteDesktop("0123456789abcdef0123456789abcdef", "Studio Mac");
  return (
    <View
      onLayout={e => compactLayout.set(e.bounds.size.width <= layout.phoneMaxWidth)}
      style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative" }}
    >
      <RemoteDesktopOverlay />
    </View>
  );
}

mount(RemoteDesktopMobileHarness);

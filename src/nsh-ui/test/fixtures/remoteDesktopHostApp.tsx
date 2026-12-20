// A native host with a different device selected in its workspace tree.
import { host, mount, View } from "nsh";
import { installBackendConnection, setFleetDeviceContextReader } from "../../src/bridge";
import { currentLocale } from "../../src/i18n";
import { initRemoteDesktopHostIndicator } from "../../src/remoteDesktopStore";
import { RemoteDesktopHostBanner } from "../../src/ui/RemoteDesktopOverlay";

currentLocale.set(host.params.locale === "zh-CN" ? "zh-CN" : host.params.locale === "zh-TW" ? "zh-TW" : "en-US");
const shared = { controllerName: "Tablet with a long name ".repeat(5), startedAtMs: 1,
  displayName: "Desktop", transportMode: "glass_link", routeTier: "direct_lan", privacyScreenActive: false };
let activeSessions = [
  { ...shared, sessionId: "watch", viewOnly: true },
  { ...shared, sessionId: "control", viewOnly: false },
  { ...shared, sessionId: "legacy", controllerName: "Phone" },
];

installBackendConnection({
  kind: "native", state: () => "connected", error: () => "", lastSeq: () => null,
  ready: async () => ({ version: "2.0.0", platform: "linux", dataDir: null }),
  fleet: () => ({ protocol: 1, cursorState: {}, deviceId: "this-device" }),
  subscribe: () => () => {},
  async invoke(command, args) {
    if (command === "fleet_events") return new Promise(() => {});
    if (command === "remote_desktop_host_status") return { activeSessions };
    if (command === "remote_desktop_close") {
      const { sessionId } = args?.request as { sessionId: string };
      activeSessions = activeSessions.filter(row => row.sessionId !== sessionId);
      return { closed: true };
    }
    return { closed: false };
  },
});
setFleetDeviceContextReader(() => "other-device");

mount(() => {
  initRemoteDesktopHostIndicator();
  return <View style={{ flex: 1 }}><RemoteDesktopHostBanner /></View>;
});

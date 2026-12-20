// Native file commands on the actual desktop overlay, with a relocated
// Downloads folder and a name that collided with an existing local file.
import { mount, signal, Text, View } from "nsh";
import { installBackendConnection, installWindowShell } from "../../src/bridge";
import { createNshDesktopShell } from "../../src/nshDesktopShell";
import { startDesktopTransfer } from "../../src/remoteDesktopFiles";
import { openRemoteDesktop, receiveRemoteDesktopViewerEvent } from "../../src/remoteDesktopStore";
import { RemoteDesktopOverlay } from "../../src/ui/RemoteDesktopOverlay";

const revealed = signal("");
const picker = signal("Choose a local file");
const destination = "/Volumes/Drive/Downloads/notes (2).pdf";
installBackendConnection({
  kind: "native", state: () => "connected", error: () => "", lastSeq: () => 0,
  ready: async () => ({ version: "2.0.0", platform: "macos", dataDir: "/tmp" }),
  subscribe: () => () => undefined,
  async invoke(command, args) {
    if (command === "remote_desktop_local_viewer_open") return {
      viewerId: "viewer-files", sessionId: "rd-file-test",
      viewerUrl: "http://127.0.0.1:54100/#" + "a".repeat(64), supportsFileTransfer: true,
      transportMode: "glass_link", routeTier: "direct_lan", codec: "h264",
    };
    if (command === "remote_desktop_local_transfer") return {
      phase: "completed", name: "notes (2).pdf", totalBytes: 1024, transferredBytes: 1024,
      destinationPath: destination,
    };
    if (command === "reveal_in_explorer") revealed.set((args?.request as { path: string }).path);
    return { ok: true };
  },
});

installWindowShell(createNshDesktopShell({
  async pickFileDialog() {
    installBackendConnection({
      kind: "mesh", state: () => "connected", error: () => "", lastSeq: () => 0,
      ready: async () => ({ version: "2.0.0", platform: "windows", dataDir: null }),
      subscribe: () => () => undefined,
      async invoke(command, args) {
        if (command === "remote_desktop_local_transfer" || JSON.stringify(args ?? {}).includes("private-note")) {
          picker.set("Controller path forwarded");
        }
        return {};
      },
    });
    picker.set("Picker closed safely");
    return ["/local/private-note.txt"];
  },
}));

function App() {
  void openRemoteDesktop("desk-1", "Desktop").then(async () => {
    receiveRemoteDesktopViewerEvent(JSON.stringify({ port: "54100", type: "frame", width: 1280, height: 720 }));
    await startDesktopTransfer("receive");
  });
  return (
    <View style={{ flex: 1, flexDirection: "column" }}>
      <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <RemoteDesktopOverlay />
      </View>
      <Text>{"Revealed " + revealed()}</Text>
      <View testID="change-during-file-picker" onPress={() => void startDesktopTransfer("file")}>
        <Text>{picker()}</Text>
      </View>
    </View>
  );
}

mount(App);

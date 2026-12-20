// Headless harness verifying the local "Allow unlocking this device" row & password modal
// directly beneath "Allow other devices to control this device" in AccountDevicesPage.
import { mount, Scroll, View } from "nsh";
import type { BackendConnection } from "../../src/backendConnection";
import { installBackendConnection } from "../../src/bridge";
import { installControllerPort } from "../../src/controller/controllerPort";
import { AccountDevicesPage } from "../../src/scenes/AccountDevicesPage";
import { compactLayout, layout, palette } from "../../src/theme";
import { ToastHost } from "../../src/ui/overlays";

let unlockEnabled = false;
let hasPassword = false;

const fakeConn: BackendConnection = {
  kind: "native",
  state: () => "connected",
  error: () => "",
  lastSeq: () => 0,
  async ready() {
    return { version: "2.0.0", platform: "macos", dataDir: "/tmp" };
  },
  async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    if (command === "remote_connect_status") {
      return {
        connections: [],
        relay_connected: false,
        relay_url: null,
        active_method: null,
        clients: [],
        bot_connected: false,
        bot_verbose_mode: false,
        remote_control_allowed: true,
      } as T;
    }
    if (command === "remote_connect_get_methods") {
      return [] as T;
    }
    if (command === "remote_connect_get_form_state") {
      return {} as T;
    }
    if (command === "remote_desktop_unlock_status") {
      return {
        enabled: unlockEnabled,
        hasPassword,
        supported: true,
        helperReady: false,
        setupReason: "unlock_macos_screen_sharing_required",
        username: "alice",
        platform: "macos",
        screenLocked: false,
      } as T;
    }
    if (command === "remote_desktop_set_unlock") {
      const req = (args?.request ?? {}) as { enabled?: boolean; password?: string | null };
      if (!req.enabled) {
        unlockEnabled = false;
        hasPassword = false;
      } else {
        if (!req.password) throw new Error("unlock_password_required");
        unlockEnabled = true;
        hasPassword = true;
      }
      return {
        enabled: unlockEnabled,
        hasPassword,
        supported: true,
        helperReady: true,
        setupReason: null,
        username: "alice",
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

function RemoteUnlockSettingsHarness() {
  return (
    <View
      onLayout={e => compactLayout.set(e.bounds.size.width <= layout.phoneMaxWidth)}
      style={{ flex: 1, backgroundColor: palette().canvas }}
    >
      <Scroll style={{ flex: 1 }}>
        <View style={{ padding: 24 }}>
          <AccountDevicesPage />
        </View>
      </Scroll>
      <ToastHost />
    </View>
  );
}

mount(RemoteUnlockSettingsHarness);

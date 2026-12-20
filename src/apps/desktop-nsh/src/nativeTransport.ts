// Installs the in-process backend and the native shell into the shared UI.
//
// The backend runs in this process (`openbitfun-nsh`, crate `openbitfun-nsh-native`
// registers `openbitfun/native`); the UI reaches it only through the generic
// backend connection, so the same `src/nsh-ui` app runs here unchanged. This
// module must be imported before the UI so nothing calls the page host first.

import { Backend } from "openbitfun/native";
import { installBackendConnection, installWindowShell, invokeCommand, listenEvent } from "../../../nsh-ui/src/bridge";
import { createJsonWireConnection, type JsonWireConnection } from "../../../nsh-ui/src/jsonWireConnection";
import { createNshDesktopShell } from "../../../nsh-ui/src/nshDesktopShell";
import { startNshShellRequests } from "../../../nsh-ui/src/nshShellRequests";
import trayMark from "../assets/tray-mark.svg";

/** Members the contract marks optional: a host that lacks them is refused per call, loudly. */
interface OptionalBackendMembers {
  onReopen?: (listener: () => void) => () => void;
  desktopPointer?: (title: string) => Promise<string>;
  pickDirectory?: (optionsJson: string) => Promise<string>;
  pickFileDialog?: (optionsJson: string) => Promise<string>;
  saveTextFile?: (optionsJson: string) => Promise<boolean>;
  saveBinaryFile?: (optionsJson: string) => Promise<boolean>;
}

const optional = Backend as unknown as OptionalBackendMembers;

interface NativeInstallation {
  connection: JsonWireConnection;
  createConnection: typeof createJsonWireConnection;
  installConnection: typeof installBackendConnection;
  stopShellRequests: () => void;
}

// The installation lives in the JS realm across module replacements.
// Reuse the stream until its implementation changes, then resume its cursor.
const installationKey = Symbol.for("openbitfun.nativeTransport");
const nativeRealm = globalThis as typeof globalThis & { [installationKey]?: NativeInstallation };
const previous = nativeRealm[installationKey];
previous?.stopShellRequests();

let connection: JsonWireConnection;
if (previous?.createConnection === createJsonWireConnection && previous.installConnection === installBackendConnection) {
  connection = previous.connection;
} else {
  previous?.connection.close();
  connection = createJsonWireConnection(Backend, {
    kind: "native",
    afterSeq: previous ? previous.connection.lastSeq() ?? 0 : undefined,
  });
}
installBackendConnection(connection);

const shell = createNshDesktopShell({
  readPointer: typeof optional.desktopPointer === "function"
    ? async title => JSON.parse(await optional.desktopPointer!(title))
    : undefined,
  trayIcon: trayMark,
  onReopen: optional.onReopen,
  saveTextFile: typeof optional.saveTextFile === "function"
    ? async options => await optional.saveTextFile!(JSON.stringify(options)) ? "saved" : "cancelled"
    : undefined,
  saveBinaryFile: typeof optional.saveBinaryFile === "function"
    ? async options => await optional.saveBinaryFile!(JSON.stringify(options)) ? "saved" : "cancelled"
    : undefined,
  pickDirectory:
    typeof optional.pickDirectory === "function"
      ? async options => {
          const text = await optional.pickDirectory!(JSON.stringify(options));
          const value: unknown = text ? JSON.parse(text) : null;
          return typeof value === "string" && value ? value : null;
        }
      : undefined,
  pickFileDialog:
    typeof optional.pickFileDialog === "function"
      ? async options => {
          const text = await optional.pickFileDialog!(JSON.stringify(options));
          const value: unknown = text ? JSON.parse(text) : null;
          if (Array.isArray(value)) {
            return value.filter((item): item is string => typeof item === "string" && Boolean(item));
          }
          return typeof value === "string" && value ? value : null;
        }
      : undefined,
});

installWindowShell(shell);
// The backend asks this shell for window, tray, notification, clipboard,
// login-item and lifecycle operations its commands need.
nativeRealm[installationKey] = {
  connection,
  createConnection: createJsonWireConnection,
  installConnection: installBackendConnection,
  stopShellRequests: startNshShellRequests({ shell, invokeCommand, listenEvent }),
};

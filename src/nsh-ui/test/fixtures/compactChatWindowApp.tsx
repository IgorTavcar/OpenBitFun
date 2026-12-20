// Headless harness for the native floating compact chat window and its web overlay,
// reproducing synchronous `Window.open(render, options)` evaluation before the handle returns.
import "../../src/agentEvents";
import { host, mount, signal, View, type JSX } from "nsh";
import {
  CompactChatSurface,
  installCompactChatWindowDriver,
  startCompactChatWindow,
} from "../../src/compactChatWindow";
import { openCompactChat } from "../../src/miniAppChatBridge";
import { loadWorkspaces } from "../../src/state";
import { selectAppearancePreset, type AppearanceId } from "../../src/theme";

const titleBarLeft = signal(0);
const titleBarRight = signal(0);
const fullscreen = signal(false);
const webOverlay = signal(false);
const renderedWindow = signal<JSX.Element | null>(null);

installCompactChatWindowDriver({
  open(render, options) {
    host.post("openbitfun.compactOpened", {
      id: options.id,
      titleBar: options.titleBar ?? null,
    });
    // Render synchronously before returning the handle, matching real `Window.open`.
    renderedWindow.set(render());
    return {
      focus: () => undefined,
      show: () => undefined,
      close: () => {
        renderedWindow.set(null);
      },
      setLevel: () => undefined,
      titleBarLeft: () => titleBarLeft(),
      titleBarRight: () => titleBarRight(),
      isFullscreen: () => fullscreen(),
    };
  },
});

host.on<{
  titleBarLeft?: number;
  titleBarRight?: number;
  fullscreen?: boolean;
  appearanceId?: AppearanceId;
  webOverlay?: boolean;
}>("openbitfun.compactControl", msg => {
  if (typeof msg.titleBarLeft === "number") titleBarLeft.set(msg.titleBarLeft);
  if (typeof msg.titleBarRight === "number") titleBarRight.set(msg.titleBarRight);
  if (typeof msg.fullscreen === "boolean") fullscreen.set(msg.fullscreen);
  if (msg.appearanceId) selectAppearancePreset(msg.appearanceId);
  if (typeof msg.webOverlay === "boolean") webOverlay.set(msg.webOverlay);
});

void loadWorkspaces();

function CompactChatWindowHarness() {
  startCompactChatWindow(
    {
      showMain: () => undefined,
      hideMain: () => undefined,
    },
    { force: true },
  );
  void openCompactChat("compact", { preferPrimaryAssistant: false });

  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
      <If when={webOverlay()} else={renderedWindow()}>
        <CompactChatSurface />
      </If>
    </View>
  );
}

mount(CompactChatWindowHarness);

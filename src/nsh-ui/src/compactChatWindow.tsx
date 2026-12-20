// Narrow phone-width floating compact chat surface.
//
// Shared by two entry points:
// 1. The bottom-left account menu's "Compact mode" entry.
// 2. Standalone Agentic MiniApps invoking `app.chat.open(...)` / `toggle(...)`.
//
// On native desktop (`nsh/desktop`), runs inside a floating OS window
// (`Window.open`, level `"floating"`) so it never gets occluded by a MiniApp's
// native `<WebView>` and can stay pinned beside any workspace or Space. On web
// and mobile targets without multi-window support, `App.tsx` renders the exact
// same `CompactChatSurface` inside a narrow floating drawer.

import {
  cleanup,
  platform,
  Scroll,
  signal,
  Text,
  View,
  type JSX,
} from "nsh";
import { displays, isAvailable, Window, type WindowOptions, type WindowRef } from "nsh/desktop";
import { tr } from "./i18n";
import {
  closeCompactChat,
  compactChatMode,
  compactChatNativeAvailable,
  compactChatOpen,
  compactChatPinned,
  ensureNormalSessionForMiniApp,
  expandCompactChatToMainWindow,
  installCompactChatHost,
  setCompactChatPinned,
  type CompactChatMode,
} from "./miniAppChatBridge";
import {
  activeSession,
  activeWorkspace,
  createSessionInWorkspace,
} from "./state";
import { SessionsScene } from "./scenes/SessionsScene";
import { DeviceSidebarTree } from "./ui/deviceSidebar";
import { IconButton, TooltipBubble } from "./ui/primitives";
import { WindowsChromeTitleBar } from "./ui/titleBar";
import { elevationShadow, layout, palette, radii, space, textStyle, uiFontWeight } from "./theme";
import { desktopWheelLineHeight } from "./ui/motion";

export const COMPACT_CHAT_WINDOW_ID = "openbitfun-compact-chat";
export const COMPACT_CHAT_WIDTH = 400;
export const COMPACT_CHAT_HEIGHT = 680;
export const COMPACT_CHAT_MIN_WIDTH = 340;
export const COMPACT_CHAT_MIN_HEIGHT = 480;

export interface CompactChatWindowHandle {
  focus(): void;
  show(): void;
  close(): void;
  setLevel(level: "floating" | "normal"): void;
  titleBarLeft(): number;
  titleBarRight(): number;
  isFullscreen?(): boolean;
}

export interface CompactChatWindowDriver {
  open(
    render: () => JSX.Element,
    options: WindowOptions,
    events: { onClosePress?: () => void; onClose?: () => void },
  ): CompactChatWindowHandle;
}

const nshCompactChatWindowDriver: CompactChatWindowDriver = {
  open(render, options, events) {
    const ref: WindowRef = Window.open(render, options);
    if (events.onClosePress) ref.on("closePress", () => events.onClosePress?.());
    if (events.onClose) ref.on("close", () => events.onClose?.());
    return {
      focus: () => {
        ref.show();
        ref.focus();
      },
      show: () => ref.show(),
      close: () => ref.close(),
      setLevel: level => ref.set({ level }),
      titleBarLeft: () => ref.titleBar().left,
      titleBarRight: () => ref.titleBar().right,
      isFullscreen: () => ref.state()?.mode === "fullScreen",
    };
  },
};

let compactWindowDriver: CompactChatWindowDriver = nshCompactChatWindowDriver;

export function installCompactChatWindowDriver(next: CompactChatWindowDriver | null): CompactChatWindowDriver {
  const prev = compactWindowDriver;
  compactWindowDriver = next ?? nshCompactChatWindowDriver;
  return prev;
}

export interface CompactChatWindowHostDeps {
  showMain(): void;
  hideMain(): void;
  mainWindowBounds?(): { origin: { x: number; y: number }; size: { width: number; height: number } } | null;
}

/**
 * Shared phone-width normal session surface rendered inside either the native
 * desktop floating window or the web floating side panel.
 */
export function CompactChatSurface(props: {
  nativeWindow?: boolean;
  getHandle?: () => CompactChatWindowHandle | null;
  onExpand?: () => void;
  onClose?: () => void;
}) {
  const os = platform.os;
  const showSessions = signal(false);
  const titleBarLeft = () => props.getHandle?.()?.titleBarLeft() ?? 0;
  const titleBarRight = () => props.getHandle?.()?.titleBarRight() ?? 0;
  const isFullscreen = () => props.getHandle?.()?.isFullscreen?.() ?? false;
  // On Windows, NSH overlays the native minimize/maximize/close caption buttons on
  // the client area. Host them in the same chrome title bar strip as the main window
  // so compact header actions sit cleanly below without overlapping system controls.
  const hasWindowsTitleBar = () => Boolean(props.nativeWindow) && os === "windows" && !isFullscreen();
  const leftInset = () => {
    if (!props.nativeWindow || os !== "macos" || isFullscreen()) return space.sm;
    const left = titleBarLeft();
    return left > 0 ? Math.max(layout.trafficLightInset, Math.ceil(left) + space.sm) : layout.trafficLightInset;
  };
  const rightInset = () =>
    props.nativeWindow && os !== "macos" && !hasWindowsTitleBar()
      ? Math.max(space.sm, Math.ceil(titleBarRight()))
      : space.sm;
  const showCloseBtn = () =>
    !props.nativeWindow || (os !== "macos" && !hasWindowsTitleBar() && titleBarRight() === 0);

  const headerTitle = () => {
    const title = activeSession()?.sessionName?.trim();
    if (title) return title;
    const ws = activeWorkspace()?.name?.trim();
    return ws || tr("product.name");
  };

  const startFreshSession = async () => {
    showSessions.set(false);
    await ensureNormalSessionForMiniApp({ preferPrimaryAssistant: false });
    await createSessionInWorkspace(tr("nav.newSession"));
  };

  return (
    <View
      testID="compact-chat-surface"
      accessibilityLabel="compact-chat-surface"
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        flexDirection: "column",
        backgroundColor: palette().canvas,
      }}
    >
      <If when={hasWindowsTitleBar()}>
        <WindowsChromeTitleBar
          testID="compact-chat-windows-title-bar"
          title={() => tr("product.name")}
        />
      </If>
      <View
        testID="compact-chat-header"
        desktop={props.nativeWindow && !hasWindowsTitleBar() ? { windowDrag: true } : undefined}
        style={{
          minHeight: layout.topBarHeight,
          flexShrink: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingLeft: leftInset(),
          paddingRight: rightInset(),
          borderBottomWidth: 1,
          borderColor: palette().borderSubtle,
          backgroundColor: palette().canvas,
        }}
      >
        <IconButton
          icon="sidebar"
          size="xs"
          active={showSessions()}
          accessibilityLabel="compact-chat-sessions"
          tooltip={<TooltipBubble text={tr("shell.compactModeSessions")} />}
          onPress={() => showSessions.update(open => !open)}
        />
        <Text
          style={{
            ...textStyle("label", { color: palette().text }),
            fontWeight: uiFontWeight("600"),
            flex: 1,
            minWidth: 0,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {headerTitle()}
        </Text>
        <IconButton
          icon="plus"
          size="xs"
          accessibilityLabel="compact-chat-new-session"
          tooltip={<TooltipBubble text={tr("nav.newSession")} />}
          onPress={() => void startFreshSession()}
        />
        <If when={Boolean(props.nativeWindow)}>
          <IconButton
            icon="pin"
            size="xs"
            active={compactChatPinned()}
            accessibilityLabel="compact-chat-pin"
            tooltip={<TooltipBubble text={tr(compactChatPinned() ? "shell.compactModeUnpin" : "shell.compactModePin")} />}
            onPress={() => setCompactChatPinned(!compactChatPinned())}
          />
        </If>
        <IconButton
          icon="maximize"
          size="xs"
          accessibilityLabel="compact-chat-expand"
          tooltip={<TooltipBubble text={tr("shell.compactModeExpand")} />}
          onPress={() => (props.onExpand ? props.onExpand() : expandCompactChatToMainWindow())}
        />
        <If when={showCloseBtn()}>
          <IconButton
            icon="close"
            size="xs"
            accessibilityLabel="compact-chat-close"
            tooltip={<TooltipBubble text={tr("common.close")} />}
            onPress={() => (props.onClose ? props.onClose() : closeCompactChat())}
          />
        </If>
      </View>

      <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
        <If
          when={showSessions()}
          else={<SessionsScene />}
        >
          <Scroll wheelLineHeight={desktopWheelLineHeight()} style={{ flex: 1, minHeight: 0 }}>
            <View style={{ paddingVertical: space.sm }}>
              <DeviceSidebarTree onNavigate={() => showSessions.set(false)} />
            </View>
          </Scroll>
        </If>
      </View>
    </View>
  );
}

/** Floating panel fallback rendered inside `App.tsx` whenever no native desktop compact window host is installed. */
export function CompactChatWebOverlay() {
  return (
    <If when={compactChatOpen() && !compactChatNativeAvailable()}>
      <View
        testID="compact-chat-web-overlay"
        accessibilityLabel="compact-chat-web-overlay"
        style={{
          position: "absolute",
          top: space.md,
          right: space.md,
          bottom: space.md,
          width: COMPACT_CHAT_WIDTH,
          maxWidth: "92%",
          zIndex: 25,
          borderRadius: radii.lg,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: palette().border,
          backgroundColor: palette().canvas,
          boxShadow: elevationShadow(3),
          overflow: "hidden",
          flexDirection: "column",
        }}
      >
        <CompactChatSurface
          onExpand={() => expandCompactChatToMainWindow()}
          onClose={() => closeCompactChat({ restoreMain: false })}
        />
      </View>
    </If>
  );
}

function initialWindowOrigin(
  deps: CompactChatWindowHostDeps,
): { x: number; y: number } | undefined {
  try {
    const main = deps.mainWindowBounds?.();
    const list = displays();
    const primary = list.find(d => d.primary) ?? list[0];
    const work = primary?.visibleBounds;
    if (main) {
      const rightEdge = main.origin.x + main.size.width;
      const desiredX = rightEdge - COMPACT_CHAT_WIDTH - space.lg;
      const desiredY = main.origin.y + Math.max(space.xxl, Math.round((main.size.height - COMPACT_CHAT_HEIGHT) / 2));
      if (work) {
        return {
          x: Math.max(work.origin.x + space.md, Math.min(work.origin.x + work.size.width - COMPACT_CHAT_WIDTH - space.md, desiredX)),
          y: Math.max(work.origin.y + space.md, Math.min(work.origin.y + work.size.height - COMPACT_CHAT_HEIGHT - space.md, desiredY)),
        };
      }
      return { x: desiredX, y: desiredY };
    }
    if (work) {
      return {
        x: Math.max(work.origin.x + space.md, work.origin.x + work.size.width - COMPACT_CHAT_WIDTH - space.xxl),
        y: Math.max(work.origin.y + space.md, work.origin.y + Math.round((work.size.height - COMPACT_CHAT_HEIGHT) / 2)),
      };
    }
  } catch {
    // Headless test hosts may not expose displays.
  }
  return undefined;
}

const stopCompactChatController = signal<(() => void) | null>(null);

/**
 * Installs the native desktop floating compact chat window controller.
 * Called once from `nshDesktopShell.ts` alongside `startDesktopPresence` and `startMiniAppWindows`.
 */
export function startCompactChatWindow(
  deps: CompactChatWindowHostDeps,
  options: { force?: boolean } = {},
): () => void {
  if (!isAvailable && !options.force) return () => undefined;
  const stop = stopCompactChatController();
  if (stop) return stop;
  let activeHandle: CompactChatWindowHandle | null = null;
  let closingProgrammatically = false;

  const closeWindow = (restoreMain?: boolean) => {
    const handle = activeHandle;
    activeHandle = null;
    if (handle) {
      closingProgrammatically = true;
      try {
        handle.close();
      } finally {
        closingProgrammatically = false;
      }
    }
    if (restoreMain) {
      deps.showMain();
    }
  };

  const openWindow = (mode: CompactChatMode) => {
    if (mode === "compact") {
      deps.hideMain();
    }
    if (activeHandle) {
      activeHandle.setLevel(compactChatPinned() ? "floating" : "normal");
      activeHandle.focus();
      return;
    }
    const origin = initialWindowOrigin(deps);
    // Expose the window handle through a signal so bindings inside `CompactChatSurface`
    // re-evaluate and subscribe to `titleBar()` / `state()` once `open(...)` returns.
    const handleSignal = signal<CompactChatWindowHandle | null>(null);
    let handleRef: CompactChatWindowHandle | null = null;
    handleRef = compactWindowDriver.open(
      () => {
        cleanup(() => {
          if (activeHandle === handleRef) {
            activeHandle = null;
          }
        });
        return (
          <CompactChatSurface
            nativeWindow
            getHandle={() => handleSignal()}
            onExpand={() => expandCompactChatToMainWindow()}
            onClose={() => closeCompactChat()}
          />
        );
      },
      {
        id: COMPACT_CHAT_WINDOW_ID,
        title: tr("product.name"),
        defaultSize: { width: COMPACT_CHAT_WIDTH, height: COMPACT_CHAT_HEIGHT },
        minSize: { width: COMPACT_CHAT_MIN_WIDTH, height: COMPACT_CHAT_MIN_HEIGHT },
        defaultPosition: origin ?? "center",
        level: compactChatPinned() ? "floating" : "normal",
        titleBar: { style: "hidden", height: layout.topBarHeight },
        resizable: true,
        closeOnPress: false,
      },
      {
        onClosePress: () => {
          closeCompactChat();
        },
        onClose: () => {
          const wasCompactMode = compactChatMode() === "compact";
          activeHandle = null;
          if (!closingProgrammatically) {
            compactChatOpen.set(false);
            compactChatMode.set(null);
            if (wasCompactMode) deps.showMain();
          }
        },
      },
    );
    activeHandle = handleRef;
    handleSignal.set(handleRef);
  };

  installCompactChatHost({
    open: openWindow,
    close: closeWindow,
    focus: () => activeHandle?.focus(),
    setPinned: pinned => activeHandle?.setLevel(pinned ? "floating" : "normal"),
  });

  const stopController = () => {
    closeWindow(false);
    installCompactChatHost(null);
    compactChatOpen.set(false);
    compactChatMode.set(null);
    stopCompactChatController.set(null);
  };
  stopCompactChatController.set(stopController);
  return stopController;
}

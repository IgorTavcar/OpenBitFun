// Standalone native OS window host for Remote Desktop on Desktop NSH.
//
// Opens an independent resizable/fullscreenable OS window via `nsh/desktop`'s
// `Window.open(...)` so remote desktop sessions live side-by-side with the main
// OpenBitFun window (and can be dragged onto another monitor or full-screened)
// instead of covering the main workspace UI. Mobile and Browser targets without
// multi-window support fall back to `RemoteDesktopOverlay` in `App.tsx`.

import { cleanup, platform, signal, type JSX } from "nsh";
import { displays, isAvailable, Window, type WindowOptions, type WindowRef } from "nsh/desktop";
import { tr } from "./i18n";
import { closeRemoteDesktop, installRemoteDesktopWindowHost, releaseRemoteDesktopInput } from "./remoteDesktopStore";
import { layout, space } from "./theme";
import { RemoteDesktopSurface, type RemoteDesktopSurfaceWindowHandle } from "./ui/RemoteDesktopOverlay";

export const REMOTE_DESKTOP_WINDOW_ID = "openbitfun-remote-desktop";
export const REMOTE_DESKTOP_DEFAULT_WIDTH = 1280;
export const REMOTE_DESKTOP_DEFAULT_HEIGHT = 800;
export const REMOTE_DESKTOP_MIN_WIDTH = 640;
export const REMOTE_DESKTOP_MIN_HEIGHT = 420;

export interface RemoteDesktopWindowHandle extends RemoteDesktopSurfaceWindowHandle {
  focus(): void;
  show(): void;
  close(): void;
  setTitle(title: string): void;
}

/** True while the standalone Remote Desktop OS window holds keyboard focus. */
export const remoteDesktopWindowFocused = signal(false);

export interface RemoteDesktopWindowDriver {
  open(
    render: () => JSX.Element,
    options: WindowOptions,
    events: {
      onClosePress?: () => void;
      onClose?: () => void;
      onFocusChange?: (focused: boolean) => void;
    },
  ): RemoteDesktopWindowHandle;
}

const nshRemoteDesktopWindowDriver: RemoteDesktopWindowDriver = {
  open(render, options, events) {
    const ref: WindowRef = Window.open(render, options);
    if (events.onClosePress) ref.on("closePress", () => events.onClosePress?.());
    if (events.onClose) ref.on("close", () => events.onClose?.());
    if (events.onFocusChange) {
      ref.on("focusChange", ev => events.onFocusChange?.(Boolean(ev.focused)));
      if (ref.state()?.focused) events.onFocusChange(true);
    }
    return {
      focus: () => {
        ref.show();
        ref.focus();
      },
      show: () => ref.show(),
      close: () => ref.close(),
      setTitle: title => ref.set({ title }),
      titleBarLeft: () => ref.titleBar().left,
      titleBarRight: () => ref.titleBar().right,
      isFullscreen: () => ref.state()?.mode === "fullScreen",
      toggleFullscreen: () => {
        const mode = ref.state()?.mode;
        ref.setMode(mode === "fullScreen" ? "normal" : "fullScreen");
      },
    };
  },
};

let windowDriver: RemoteDesktopWindowDriver = nshRemoteDesktopWindowDriver;

/** Replaces the standalone window driver (headless tests). Returns the previous driver. */
export function installRemoteDesktopWindowDriver(
  next: RemoteDesktopWindowDriver | null,
): RemoteDesktopWindowDriver {
  const prev = windowDriver;
  windowDriver = next ?? nshRemoteDesktopWindowDriver;
  return prev;
}

function initialWindowSize(): { width: number; height: number } {
  try {
    const primary = displays().find(d => d.primary) ?? displays()[0];
    const work = primary?.visibleBounds;
    if (work) {
      const maxW = Math.max(REMOTE_DESKTOP_MIN_WIDTH, work.size.width - space.xxl * 3);
      const maxH = Math.max(REMOTE_DESKTOP_MIN_HEIGHT, work.size.height - space.xxl * 3);
      return {
        width: Math.min(REMOTE_DESKTOP_DEFAULT_WIDTH, maxW),
        height: Math.min(REMOTE_DESKTOP_DEFAULT_HEIGHT, maxH),
      };
    }
  } catch {
    // Headless hosts may not expose displays.
  }
  return { width: REMOTE_DESKTOP_DEFAULT_WIDTH, height: REMOTE_DESKTOP_DEFAULT_HEIGHT };
}

const stopRemoteDesktopWindowController = signal<(() => void) | null>(null);

/**
 * Installs the standalone native desktop Remote Desktop window controller.
 * Called once from `nshDesktopShell.ts` alongside `startMiniAppWindows` and `startCompactChatWindow`.
 */
export function startRemoteDesktopWindow(options: { force?: boolean } = {}): () => void {
  if (!isAvailable && !options.force) return () => undefined;
  const existing = stopRemoteDesktopWindowController();
  if (existing) return existing;

  let activeHandle: RemoteDesktopWindowHandle | null = null;
  let closingProgrammatically = false;

  const closeWindow = () => {
    const handle = activeHandle;
    activeHandle = null;
    remoteDesktopWindowFocused.set(false);
    if (handle) {
      closingProgrammatically = true;
      try {
        handle.close();
      } finally {
        closingProgrammatically = false;
      }
    }
  };

  const openWindow = (title: string) => {
    if (activeHandle) {
      activeHandle.setTitle(title);
      activeHandle.focus();
      return;
    }
    const os = platform.os;
    const size = initialWindowSize();
    const handleSignal = signal<RemoteDesktopWindowHandle | null>(null);
    let handleRef: RemoteDesktopWindowHandle | null = null;
    const titleBar =
      os === "windows"
        ? { style: "hidden" as const, height: layout.windowsTitleBarHeight }
        : os === "macos"
          ? { style: "hidden" as const, height: layout.topBarHeight }
          : undefined;

    handleRef = windowDriver.open(
      () => {
        cleanup(() => {
          if (activeHandle === handleRef) {
            activeHandle = null;
          }
        });
        return (
          <RemoteDesktopSurface
            nativeWindow
            getHandle={() => handleSignal()}
            onClose={() => void closeRemoteDesktop()}
          />
        );
      },
      {
        id: REMOTE_DESKTOP_WINDOW_ID,
        title: title || tr("device.remoteDesktop"),
        defaultSize: size,
        minSize: { width: REMOTE_DESKTOP_MIN_WIDTH, height: REMOTE_DESKTOP_MIN_HEIGHT },
        defaultPosition: "center",
        resizable: true,
        closeOnPress: false,
        titleBar,
      },
      {
        onClosePress: () => {
          void closeRemoteDesktop();
        },
        onClose: () => {
          activeHandle = null;
          remoteDesktopWindowFocused.set(false);
          if (!closingProgrammatically) {
            void closeRemoteDesktop();
          }
        },
        onFocusChange: focused => {
          remoteDesktopWindowFocused.set(focused);
          if (!focused) releaseRemoteDesktopInput();
        },
      },
    );
    activeHandle = handleRef;
    handleSignal.set(handleRef);
  };

  installRemoteDesktopWindowHost({
    open: openWindow,
    close: closeWindow,
    focus: () => activeHandle?.focus(),
    setTitle: title => activeHandle?.setTitle(title),
  });

  const stopController = () => {
    closeWindow();
    installRemoteDesktopWindowHost(null);
    stopRemoteDesktopWindowController.set(null);
  };
  stopRemoteDesktopWindowController.set(stopController);
  return stopController;
}

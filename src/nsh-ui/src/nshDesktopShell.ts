// The native NSH shell: the main window, its title bar, the application menu,
// the tray and OS notifications, all through `nsh/desktop` and `nsh`. Nothing
// here talks to the backend; a client whose backend runs elsewhere keeps this
// shell unchanged. The desktop presence windows (cards, the pet) are started
// from here and talk to this device's backend themselves (`desktopPresence.tsx`).

import { computed, effect, Notifications, platform, signal, type ImageAsset } from "nsh";
import { Application, isAvailable, Menu, Tray, Window, windows, type MenuItem, type WindowAttributes, type WindowRef } from "nsh/desktop";
import { CARD_WINDOW_PREFIX, PET_WINDOW_ID, startDesktopPresence } from "./desktopPresence";
import { startMiniAppWindows } from "./miniAppWindows";
import { COMPACT_CHAT_WINDOW_ID, startCompactChatWindow } from "./compactChatWindow";
import { remoteDesktopWindowFocused, startRemoteDesktopWindow } from "./remoteDesktopWindow";
import { compactChatMode, compactChatOpen } from "./miniAppChatBridge";
import { tr } from "./i18n";
import { effectiveKeystroke, isCaretShortcut, keystrokeReservedHere, SHORTCUT_DEFINITIONS } from "./shortcutsStore";
import { layout, macWindowControlsInset, macWindowTitleBarHeight } from "./theme";
import type { FileDialogOptions, ShellActions, WindowChromeSink, WindowShell } from "./windowShell";

export interface NshDesktopShellDeps {
  onReopen?: (listener: () => void) => () => void;
  readPointer?: import("./windowShell").ReadDesktopPointer;
  /**
   * The folder picker. NSH has a file picker but no folder picker, so the
   * native host supplies one; without it the picker is refused with a reason.
   */
  pickDirectory?: (options: { title: string; defaultPath?: string }) => Promise<string | null>;
  saveTextFile?: NonNullable<WindowShell["textFileExport"]>["run"];
  saveBinaryFile?: NonNullable<WindowShell["binaryFileExport"]>["run"];
  /**
   * Native OS open/save file dialog returning host filesystem path(s) for
   * standalone desktop MiniApp windows.
   */
  pickFileDialog?: (options: FileDialogOptions) => Promise<string | string[] | null>;
  /**
   * The menu-bar / tray icon (a template image). It is an asset of the app that
   * packages the shell (NSH keeps assets inside the app's directory), so the
   * host passes it in (an imported image is an `ImageAsset` since NSH 0.7.1,
   * a URL string before); without one no tray item is shown.
   */
  trayIcon?: ImageAsset | string;
}

/** The shell shortcuts the application menu carries (ids of `SHELL_SHORTCUTS` in `App.tsx`). */
const MENU_SHORTCUT_IDS = new Set<string>(["chat.newSession", "scene.openSettings", "panel.toggleLeft"]);
const trayUnread = signal(0);

function windowById(id: string): WindowRef | null {
  try {
    return Window.get(id);
  } catch {
    return null;
  }
}

/**
 * The app's main window: the one `mount` opens for the root (id `"main"`).
 * Reactive, and `null` until that window has opened (NSH 0.7 opens it after
 * the root renders).
 */
export function mainWindow(): WindowRef | null {
  return windowById("main");
}

export function mainWindowChrome(os: typeof platform.os): Partial<WindowAttributes> {
  if (os === "windows") return { frame: "default", titleBar: { style: "hidden", height: layout.windowsTitleBarHeight } };
  if (os === "macos") {
    return {
      titleBar: {
        style: "hidden",
        height: macWindowTitleBarHeight,
        controlsOffset: { x: macWindowControlsInset, y: macWindowControlsInset },
      },
    };
  }
  return {};
}

function showMainWindow(): void {
  const win = mainWindow();
  if (!win) return;
  win.show();
  win.focus();
}

function isPresenceOverlayWindow(win: WindowRef): boolean {
  return win.id === PET_WINDOW_ID || win.id.startsWith(CARD_WINDOW_PREFIX);
}

export function createNshDesktopShell(deps: NshDesktopShellDeps = {}): WindowShell {
  const os = platform.os;
  const closeHandlers = new Set<() => void>();
  let notificationPermissionAsked = false;
  let stopNotificationPress: (() => void) | null = null;
  // Tracks an in-flight hide (including a macOS full-screen exit before orderOut)
  // so a Dock reopen during the transition cancels the hide instead of being ignored.
  let mainWindowHiding = false;

  function hideMainWindow(): void {
    const win = mainWindow();
    if (!win) return;
    mainWindowHiding = true;
    win.hide();
  }

  function restoreMainWindow(): void {
    mainWindowHiding = false;
    showMainWindow();
  }

  function ensureMainWindowVisible(): void {
    const win = mainWindow();
    if (!win) return;
    const state = win.state();
    if (mainWindowHiding || !state || !state.visible || state.minimized) {
      restoreMainWindow();
    }
  }

  function handleReopen(): void {
    // Compact mode intentionally hides the main window behind its floating chat window.
    if (compactChatOpen() && compactChatMode() === "compact") {
      const compact = windowById(COMPACT_CHAT_WINDOW_ID);
      if (compact) {
        compact.show();
        compact.focus();
        return;
      }
    }
    const win = mainWindow();
    if (!win) return;
    const state = win.state();
    // On macOS, clicking the Dock icon while both the main window and another
    // standalone window (e.g. a Space window) are already visible raises them in
    // their existing z-order; avoid covering the secondary window.
    if (os === "macos" && !mainWindowHiding && state?.visible && !state.minimized) {
      let hasVisibleSecondary = false;
      try {
        hasVisibleSecondary = windows().some(
          candidate => !candidate.main && !isPresenceOverlayWindow(candidate) && candidate.state()?.visible === true,
        );
      } catch {
        hasVisibleSecondary = false;
      }
      if (hasVisibleSecondary) return;
    }
    restoreMainWindow();
  }

  function requestClose(): void {
    if (closeHandlers.size === 0) {
      // Nothing decides for the page: closing is the platform's default.
      mainWindow()?.close();
      return;
    }
    for (const handler of [...closeHandlers]) handler();
  }

  function menuShortcut(id: string, fallback: string): string | undefined {
    const def = SHORTCUT_DEFINITIONS.find(item => item.id === id);
    const chord = def ? effectiveKeystroke(def) : fallback;
    // Native menu accelerators can run before the field editor. Route navigation
    // remaps through the focus-aware keymap, keeping the menu action clickable.
    return chord && !isCaretShortcut(chord) && !keystrokeReservedHere(chord) ? chord : undefined;
  }

  function buildApplicationMenu(actions: ShellActions): MenuItem[] {
    // While the standalone Remote Desktop window holds focus, strip OpenBitFun's
    // Edit / File / View menu accelerators (Cmd+C/V/X/A/Z/S/W/N/O/B/J/, and Ctrl+`)
    // so AppKit passes every shortcut straight into the remote desktop WebView.
    if (remoteDesktopWindowFocused()) {
      return [
        {
          label: tr("product.name"),
          submenu: [
            {
              label: tr("shell.about.title"),
              onSelect: () => {
                ensureMainWindowVisible();
                actions.about();
              },
            },
            { type: "separator" },
            { label: tr("shell.menu.quit"), role: "quit" },
          ],
        },
      ];
    }
    return [
      {
        label: tr("product.name"),
        submenu: [
          {
            label: tr("shell.about.title"),
            onSelect: () => {
              ensureMainWindowVisible();
              actions.about();
            },
          },
          { type: "separator" },
          {
            label: tr("shell.menu.settings"),
            shortcut: menuShortcut("scene.openSettings", "mod+,"),
            onSelect: () => {
              ensureMainWindowVisible();
              actions.openSettings();
            },
          },
          { type: "separator" },
          os === "macos" && { label: tr("shell.menu.hide"), role: "hide" },
          os === "macos" && { label: tr("shell.menu.hideOthers"), role: "hideOthers" },
          os === "macos" && { label: tr("shell.menu.showAll"), role: "showAll" },
          os === "macos" && { type: "separator" },
          { label: tr("shell.menu.quit"), role: "quit" },
        ],
      },
      {
        label: tr("shell.menu.file"),
        submenu: [
          {
            label: tr("nav.newSession"),
            shortcut: menuShortcut("chat.newSession", "mod+n"),
            onSelect: () => {
              ensureMainWindowVisible();
              actions.newSession();
            },
          },
          {
            label: tr("nav.newWorkspace"),
            onSelect: () => {
              ensureMainWindowVisible();
              actions.newWorkspace();
            },
          },
          {
            label: tr("shell.openFolder"),
            shortcut: "mod+o",
            onSelect: () => {
              ensureMainWindowVisible();
              actions.openFolder();
            },
          },
          { type: "separator" },
          { label: tr("shortcuts.action.save"), shortcut: menuShortcut("file.save", "mod+s"), onSelect: () => actions.save?.() },
          { label: tr("shortcuts.action.closeTab"), shortcut: menuShortcut("tab.close", "mod+w"), onSelect: () => actions.closeTab?.() },
        ],
      },
      {
        // The editing roles act on the focused text field: they are what gives
        // every input Command-C / Command-V natively.
        label: tr("shell.menu.edit"),
        submenu: [
          { label: tr("shell.menu.undo"), role: "undo" },
          { label: tr("shell.menu.redo"), role: "redo" },
          { type: "separator" },
          { label: tr("shell.menu.cut"), role: "cut" },
          { label: tr("common.copy"), role: "copy" },
          { label: tr("common.paste"), role: "paste" },
          { label: tr("shell.menu.selectAll"), role: "selectAll" },
        ],
      },
      {
        label: tr("shell.menu.view"),
        submenu: [
          { label: tr("nav.toggleSidebar"), shortcut: menuShortcut("panel.toggleLeft", "mod+b"), onSelect: () => actions.toggleSidebar() },
          { label: tr("shortcuts.action.sidePane"), shortcut: menuShortcut("panel.toggleRight", "mod+j"), onSelect: () => actions.toggleSidePane?.() },
          { label: tr("shortcuts.action.terminal"), shortcut: menuShortcut("panel.toggleTerminal", "ctrl+`"), onSelect: () => actions.toggleTerminal?.() },
          { type: "separator" },
          { label: tr("shell.fullscreen"), role: "toggleFullScreen" },
        ],
      },
      {
        label: tr("shell.menu.window"),
        submenu: [
          { label: tr("shell.window.minimize"), role: "minimize" },
          { label: tr("shell.menu.zoom"), role: "zoom" },
          { type: "separator" },
          // Command-W closes the current tab (`tab.close`), so the window takes Shift.
          { label: tr("shell.menu.closeWindow"), shortcut: "mod+shift+w", onSelect: () => requestClose() },
        ],
      },
    ];
  }

  function buildTrayMenu(actions: ShellActions, windowVisible: boolean): MenuItem[] {
    const unread = trayUnread();
    return [
      {
        label:
          unread > 0 ? tr("shell.tray.markAllReadCount", { count: unread }) : tr("shell.tray.markAllRead"),
        disabled: unread === 0,
        onSelect: () => actions.markAllRead(),
      },
      { type: "separator" },
      windowVisible
        ? { label: tr("shell.tray.hide"), onSelect: hideMainWindow }
        : { label: tr("shell.tray.show"), onSelect: restoreMainWindow },
      {
        label: tr("nav.newSession"),
        onSelect: () => {
          restoreMainWindow();
          actions.newSession();
        },
      },
      { type: "separator" },
      { label: tr("shell.tray.restart"), onSelect: () => Application.restart() },
      { label: tr("shell.menu.quit"), onSelect: () => Application.quit() },
    ];
  }

  return {
    id: "nsh-desktop",
    nativeDragRegions: true,
    // The native backend runs the app's own update channel for this bundle
    // (`backend_protocol/native_commands/update.rs`).
    inAppUpdates: true,
    menuShortcutIds: MENU_SHORTCUT_IDS,
    async probe(sink: WindowChromeSink) {
      // macOS traffic lights and the Windows hidden title bar's native caption
      // buttons are drawn by the OS, so the page should not draw fallback controls.
      const shellOwnsControls = os === "macos" || os === "windows";
      sink.setSystemWindowControls(shellOwnsControls);
      sink.setNative(isAvailable);
      sink.setPlatform(isAvailable ? os : "");
      // The root's window registers after the app mounts (NSH 0.7): the shell
      // attaches to it when it appears instead of giving up on the first look.
      effect(() => {
        const win = mainWindow();
        if (!win) return;
        // NSH removes listeners when their owning effect reruns. Keep this
        // subscription independent of focus, bounds and title bar updates.
        win.set({ closeOnPress: false, ...mainWindowChrome(os) });
        win.on("closePress", requestClose);
      });
      effect(() => {
        const win = mainWindow();
        if (!win) return;
        const bar = win.titleBar();
        const state = win.state();
        // The title bar is hidden (nsh.json `window.titleBar`): on Windows the
        // native caption buttons live in the dedicated top title bar row.
        sink.setTitleBarInsets({ left: bar.left, right: bar.right });
        sink.setOverlayTitlebar(os === "macos" && bar.left > 0);
        sink.setSystemWindowControls(shellOwnsControls || bar.right > 0 || bar.height === 0);
        sink.setFullscreen(state?.mode === "fullScreen");
        sink.setMaximized(state?.mode === "maximized");
      });
    },
    // Drag regions are declared on the bars (`desktop={{ windowDrag: true }}`).
    startDrag() {},
    toggleMaximize() {
      const win = mainWindow();
      if (!win) return;
      win.setMode(win.state()?.mode === "maximized" ? "normal" : "maximized");
    },
    minimize() {
      mainWindow()?.minimize();
    },
    close() {
      requestClose();
    },
    async toggleFullscreen() {
      const win = mainWindow();
      if (!win) throw new Error("The window is not available");
      win.setMode(win.state()?.mode === "fullScreen" ? "normal" : "fullScreen");
    },
    async isFocused() {
      return mainWindow()?.state()?.focused ?? true;
    },
    async pickDirectory(options) {
      if (!deps.pickDirectory) throw new Error("unsupported_in_native_host: pickDirectory");
      return deps.pickDirectory(options);
    },
    async pickFileDialog(options) {
      if (!deps.pickFileDialog) throw new Error("unsupported_in_native_host: pickFileDialog");
      return deps.pickFileDialog(options);
    },
    textFileExport: deps.saveTextFile && { kind: "save", run: deps.saveTextFile },
    binaryFileExport: deps.saveBinaryFile && { kind: "save", run: deps.saveBinaryFile },
    async appVersion() {
      return null;
    },
    onCloseRequest(handler) {
      closeHandlers.add(handler);
      return () => {
        closeHandlers.delete(handler);
      };
    },
    async hideAfterCloseRequest() {
      hideMainWindow();
    },
    // The tray icon stays; the window comes back from it or from Application.on("reopen").
    async minimizeToTray() {
      hideMainWindow();
    },
    async quit() {
      Application.quit();
    },
    startIntegration(actions) {
      if (!isAvailable) return () => undefined;
      // Desktop cards, the companion pet, and standalone MiniApp windows:
      // native secondary windows of this app, installed here so they outlive
      // scenes and never exist on a phone or in a browser.
      const stopPresence = startDesktopPresence({
        readPointer: deps.readPointer,
        showMain: () => restoreMainWindow(),
        openSession: target => {
          restoreMainWindow();
          actions.openSession?.(target);
        },
        openPetSettings: () => {
          restoreMainWindow();
          (actions.openPetSettings ?? actions.openSettings)();
        },
      });
      const stopMiniAppWindows = startMiniAppWindows({
        showMain: () => restoreMainWindow(),
        pickFileDialog: deps.pickFileDialog,
        showNotification: (title, body) => showSystemNotification(title, body),
      });
      const stopCompactChat = startCompactChatWindow({
        showMain: () => restoreMainWindow(),
        hideMain: () => hideMainWindow(),
        mainWindowBounds: () => mainWindow()?.state()?.bounds ?? null,
      });
      const stopRemoteDesktopWindow = startRemoteDesktopWindow();
      // In NSH window model v2, clicking the macOS Dock icon (or a second launch
      // on Windows/Linux) dispatches `reopen` instead of showing a hidden window
      // implicitly; restore and focus the main window (or active compact chat).
      const stopReopen = Application.on("reopen", handleReopen);
      const stopRunnerReopen = os === "windows" ? deps.onReopen?.(handleReopen) : undefined;
      // The secondary windows belong to the application. Its main UI can
      // remount while they are still open, including when it is hidden.
      const stopQuit = Application.on("quit", () => {
        stopRemoteDesktopWindow();
        stopCompactChat();
        stopMiniAppWindows();
      });
      effect(() => Menu.setApplicationMenu(buildApplicationMenu(actions)));
      const windowVisible = computed(() => mainWindow()?.state()?.visible ?? false);
      effect(() => {
        // Once the window actually becomes hidden or visible again, no hide is in flight.
        windowVisible();
        mainWindowHiding = false;
      });
      effect(() => {
        if (!deps.trayIcon) return;
        Tray.set({
          icon: deps.trayIcon,
          tooltip: tr("product.name"),
          menu: buildTrayMenu(actions, windowVisible()),
          // macOS opens the menu on a click, as menu bar extras do; elsewhere a
          // click brings the window back and the secondary click opens the menu.
          onClick: os === "macos" ? undefined : () => restoreMainWindow(),
        });
      });
      return () => {
        stopRunnerReopen?.();
        stopReopen();
        stopQuit();
        stopPresence();
        stopNotificationPress?.();
        stopNotificationPress = null;
        Menu.setApplicationMenu(null);
        Tray.set(null);
      };
    },
    async setTrayUnreadCount(count) {
      trayUnread.set(count);
    },
    showSystemNotification,
  };

  async function showSystemNotification(title: string, body: string): Promise<void> {
    let permission = await Notifications.permission();
    if (permission === "default" && !notificationPermissionAsked) {
      notificationPermissionAsked = true;
      permission = await Notifications.requestPermission();
    }
    if (permission !== "granted") return;
    // A pressed notification brings the window back.
    stopNotificationPress ??= Notifications.on("press", () => restoreMainWindow());
    await Notifications.show({ id: `openbitfun-${Date.now()}`, title, body });
  }
}

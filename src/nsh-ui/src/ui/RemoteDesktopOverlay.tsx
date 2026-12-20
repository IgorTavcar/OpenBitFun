// Remote Desktop viewer surface (rendered inside a standalone OS window on Desktop,
// or as a full-viewport overlay on surfaces without multi-window support) and the
// controlled-host indicator pill.
//
// A dedicated media document handles decoding and low-latency input. The NSH
// toolbar sends typed intents. Only v1 sessions need the legacy Moonlight shim.

import { cleanup, effect, Keyboard, keyboardFrame, lifecycle, platform, safeArea, Scroll, signal, Text, untracked, View, WebView, windowSize, type JSX, type KeyEvent, type ViewRef, type WebViewRef } from "nsh";
import { isAvailable as desktopMenusAvailable, Menu, type MenuItem } from "nsh/desktop";
import { controllerPort } from "../controller/controllerPort";
import { formatBytes, formatCount, formatPercent } from "../format";
import {
  controlDesktopTransfer, desktopFileBusy, desktopFileEndpoint, desktopFilePicking,
  desktopFileReceiving, desktopFileStatus, desktopTransferLabel, dismissDesktopTransfer,
  retryDesktopTransfer, revealDesktopTransfer, startDesktopTransfer,
} from "../remoteDesktopFiles";
import { tr } from "../i18n";
import {
  closeRemoteDesktop,
  failRemoteDesktopViewer,
  receiveRemoteDesktopViewerEvent,
  remoteDesktopActiveDisplay,
  remoteDesktopAudio,
  remoteDesktopDisplays,
  remoteDesktopPlatform,
  remoteDesktopReconnecting,
  remoteDesktopTransportMode,
  remoteDesktopViewOnly,
  remoteDesktopViewerKeyboardVisible,
  switchRemoteDesktopAccess,
  switchRemoteDesktopDisplay,
  toggleRemoteDesktopAudio,
  type ViewerCommand,
  disconnectIncomingHostSession,
  installRemoteDesktopWebViewBridge,
  lockRemoteDesktopMouse,
  openRemoteDesktop,
  openRemoteDesktopKeyboard,
  remoteDesktopBitrateKbps,
  remoteDesktopClipboardSync,
  remoteDesktopError,
  remoteDesktopInputUnavailable,
  remoteDesktopFps,
  remoteDesktopHostAllowUnlock,
  remoteDesktopCanLock,
  remoteDesktopLocking,
  lockAndDisconnect,
  remoteDesktopHostScreenLocked,
  remoteDesktopHostSessions,
  remoteDesktopMouseMode,
  remoteDesktopNativeWindowAvailable,
  remoteDesktopOpen,
  remoteDesktopPhase,
  remoteDesktopResolution,
  remoteDesktopRouteTier,
  remoteDesktopSessionId,
  remoteDesktopShowStats,
  remoteDesktopTarget,
  remoteDesktopTouchMode,
  remoteDesktopNativeTouch,
  remoteDesktopUnlocking,
  remoteDesktopViewerUrl,
  sendRemoteDesktopShortcut,
  setRemoteDesktopBitrateKbps,
  setRemoteDesktopFps,
  setRemoteDesktopMouseMode,
  setRemoteDesktopResolution,
  setRemoteDesktopTouchMode,
  toggleRemoteDesktopClipboardSync,
  toggleRemoteDesktopStats,
  unlockRemoteDesktop,
  type RemoteDesktopBitrateKbps,
  type RemoteDesktopHostSessionInfo,
  type RemoteDesktopFps,
  type RemoteDesktopMouseMode,
  type RemoteDesktopResolution,
  type RemoteDesktopRouteTier,
  type RemoteDesktopShortcutId,
  type RemoteDesktopStreamPreferences,
  type RemoteDesktopTouchMode,
} from "../remoteDesktopStore";
import { compactLayout, elevationShadow, layout, palette, radii, space, textStyle, uiFontWeight, type Palette } from "../theme";
import { Icon } from "./icons";
import { desktopWheelLineHeight, Spinner } from "./motion";
import { DropdownMenu, ModalDialog, pushToast, registerEscapeDismiss, type DropdownMenuItem } from "./overlays";
import { Badge, Button, IconButton } from "./primitives";
import { WindowsChromeTitleBar } from "./titleBar";

export interface RemoteDesktopSurfaceWindowHandle {
  titleBarLeft(): number;
  titleBarRight(): number;
  isFullscreen(): boolean;
  toggleFullscreen(): void;
}

function routeTierLabel(tier: RemoteDesktopRouteTier): string {
  switch (tier) {
    case "direct_lan":
      return tr("remoteDesktop.route.lan");
    case "direct_wan":
      return tr("remoteDesktop.route.p2p");
    case "relayed_peer":
      return tr("remoteDesktop.route.relayedPeer");
    case "relayed_server":
      return tr("remoteDesktop.route.relayedServer");
    default:
      return tr("remoteDesktop.route.connecting");
  }
}

function routeTierTone(tier: RemoteDesktopRouteTier): "success" | "warning" | "neutral" {
  if (tier === "direct_lan" || tier === "direct_wan") return "success";
  if (tier === "relayed_server") return "warning";
  return "neutral";
}

function resolutionShortLabel(res: RemoteDesktopResolution): string {
  switch (res) {
    case "window":
      return tr("remoteDesktop.resolution.windowShort");
    case "720p":
      return "720p";
    case "1080p":
      return "1080p";
    case "1440p":
      return "2K";
    case "4k":
      return "4K";
  }
}

function resolutionMenuLabel(res: RemoteDesktopResolution): string {
  switch (res) {
    case "window":
      return tr("remoteDesktop.resolution.window");
    case "720p":
      return "720p (1280×720)";
    case "1080p":
      return "1080p (1920×1080)";
    case "1440p":
      return "2K (2560×1440)";
    case "4k":
      return "4K (3840×2160)";
  }
}

function bitrateShortLabel(kbps: RemoteDesktopBitrateKbps): string {
  return `${Math.round(kbps / 1000)}M`;
}

function bitrateMenuLabel(kbps: RemoteDesktopBitrateKbps): string {
  return `${Math.round(kbps / 1000)} Mbps`;
}

function mouseModeLabel(mode: RemoteDesktopMouseMode): string {
  switch (mode) {
    case "follow":
      return tr("remoteDesktop.mouseMode.follow");
    case "relative":
      return tr("remoteDesktop.mouseMode.relative");
    case "localCursor":
      return tr("remoteDesktop.mouseMode.localCursor");
  }
}

function touchModeLabel(mode: RemoteDesktopTouchMode): string {
  switch (mode) {
    case "pointAndDrag":
      return tr("remoteDesktop.touchMode.pointAndDrag");
    case "mouseRelative":
      return tr("remoteDesktop.touchMode.mouseRelative");
    case "touch":
      return tr("remoteDesktop.touchMode.touch");
    case "tablet":
      return tr("remoteDesktop.touchMode.tablet");
    case "localCursor":
      return tr("remoteDesktop.touchMode.localCursor");
  }
}

/**
 * Builds the theme & chrome-override script injected into Moonlight-Web's `<WebView>`.
 * Hides Moonlight's neon-blue sidebar drawer before first paint and styles remaining
 * connection dialogs, stats HUD, and notifications with OpenBitFun's live `palette()`.
 */
export function buildMoonlightThemeScript(
  p: Palette,
  sync?: { mouseMode: RemoteDesktopMouseMode; touchMode?: RemoteDesktopTouchMode; showStats: boolean },
): string {
  const css = [
    `:root {`,
    `  --bg-0: ${p.canvas};`,
    `  --bg-1: ${p.surfaceElevated};`,
    `  --bg-2: ${p.canvas};`,
    `  --bg-3: ${p.surfaceElevated};`,
    `  --text-1: ${p.text};`,
    `  --text-2: ${p.text};`,
    `  --accent-cyan: ${p.accent};`,
    `  --accent-cyan-2: ${p.accentHover};`,
    `  --accent-cyan-light: ${p.accent};`,
    `  --error: ${p.danger};`,
    `  --error-light: ${p.danger};`,
    `  --success: ${p.success};`,
    `  --warning: ${p.warning};`,
    `  --shadow-1: none;`,
    `  --shadow-2: none;`,
    `  --shadow-3: none;`,
    `  --shadow-button: none;`,
    `  --glow-cyan: none;`,
    `  --glow-cyan-bright: none;`,
    `}`,
    `html.stream, body.stream {`,
    `  background: ${p.canvas} !important;`,
    `  color: ${p.text} !important;`,
    `  text-shadow: none !important;`,
    `  user-select: none !important;`,
    `  -webkit-user-select: none !important;`,
    `  overscroll-behavior: none !important;`,
    `  touch-action: none !important;`,
    `}`,
    `#input, #root {`,
    `  user-select: none !important;`,
    `  -webkit-user-select: none !important;`,
    `  overscroll-behavior: none !important;`,
    `  touch-action: none !important;`,
    `}`,
    `body::before { background: ${p.canvas} !important; }`,
    `#sidebar-root, .sidebar-overlay, #sidebar-button {`,
    `  display: none !important;`,
    `  visibility: hidden !important;`,
    `  pointer-events: none !important;`,
    `}`,
    `.modal-background {`,
    `  background-color: ${p.scrimBg} !important;`,
    `  backdrop-filter: blur(8px) !important;`,
    `}`,
    `.modal-content {`,
    `  background: ${p.surfaceElevated} !important;`,
    `  border: 1px solid ${p.border} !important;`,
    `  border-radius: 12px !important;`,
    `  box-shadow: none !important;`,
    `  color: ${p.text} !important;`,
    `  text-shadow: none !important;`,
    `  font-size: 13px !important;`,
    `  line-height: 1.5 !important;`,
    `  max-width: 440px !important;`,
    `  padding: 16px 20px !important;`,
    `}`,
    `.modal-content h2, .modal-content h3 {`,
    `  color: ${p.text} !important;`,
    `  text-shadow: none !important;`,
    `  font-size: 14px !important;`,
    `  font-weight: 600 !important;`,
    `}`,
    `.modal-content p, .modal-content div, .modal-content span {`,
    `  color: ${p.textSecondary} !important;`,
    `  text-shadow: none !important;`,
    `}`,
    `.modal-content button {`,
    `  background: ${p.buttonSecondaryBg} !important;`,
    `  color: ${p.text} !important;`,
    `  border: 1px solid ${p.border} !important;`,
    `  border-radius: 8px !important;`,
    `  box-shadow: none !important;`,
    `  text-shadow: none !important;`,
    `  font-size: 13px !important;`,
    `  padding: 6px 12px !important;`,
    `}`,
    `.modal-content button:hover {`,
    `  background: ${p.buttonSecondaryHover} !important;`,
    `  border-color: ${p.borderStrong} !important;`,
    `}`,
    `.video-stats {`,
    `  position: fixed !important;`,
    `  top: 10px !important;`,
    `  left: 10px !important;`,
    `  padding: 8px 12px !important;`,
    `  border-radius: 8px !important;`,
    `  background: ${p.glassOverlayBg} !important;`,
    `  border: 1px solid ${p.borderSubtle} !important;`,
    `  color: ${p.text} !important;`,
    `  text-shadow: none !important;`,
    `  font-size: 11px !important;`,
    `  line-height: 1.45 !important;`,
    `  font-variant-numeric: tabular-nums !important;`,
    `  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace !important;`,
    `  backdrop-filter: blur(10px) !important;`,
    `  white-space: pre !important;`,
    `}`,
    `#notification-list > * {`,
    `  background: ${p.surfaceElevated} !important;`,
    `  border: 1px solid ${p.border} !important;`,
    `  color: ${p.text} !important;`,
    `  box-shadow: none !important;`,
    `  text-shadow: none !important;`,
    `  border-radius: 8px !important;`,
    `}`,
  ].join("\n");

  const syncBlock = sync
    ? `
    (function syncAppState(attempt) {
      var app = window.app;
      var stream = app && typeof app.getStream === "function" ? app.getStream() : null;
      if (app && stream) {
        try {
          if (typeof app.getInputConfig === "function" && typeof app.setInputConfig === "function") {
            var cfg = app.getInputConfig();
            if (cfg) {
              var changed = false;
              if (cfg.mouseMode !== ${JSON.stringify(sync.mouseMode)}) {
                cfg.mouseMode = ${JSON.stringify(sync.mouseMode)};
                changed = true;
              }
              ${
                sync.touchMode
                  ? `if (cfg.touchMode !== ${JSON.stringify(sync.touchMode)}) {
                cfg.touchMode = ${JSON.stringify(sync.touchMode)};
                changed = true;
              }`
                  : ""
              }
              if (changed) app.setInputConfig(cfg);
            }
          }
          var stats = typeof stream.getStats === "function" ? stream.getStats() : null;
          if (stats && typeof stats.setEnabled === "function") {
            stats.setEnabled(${sync.showStats ? "true" : "false"});
          }
        } catch (_e) {}
        return;
      }
      if (attempt < 60) {
        window.setTimeout(function () { syncAppState(attempt + 1); }, 50);
      }
    })(0);`
    : "";

  const inputEnhancementBlock = `
    (function installRemoteInputEnhancements(attempt) {
      var app = window.app;
      var stream = app && typeof app.getStream === "function" ? app.getStream() : null;
      var input = stream && typeof stream.getInput === "function" ? stream.getInput() : null;
      if (!app || !stream || !input) {
        if (attempt < 80) {
          window.setTimeout(function () { installRemoteInputEnhancements(attempt + 1); }, 50);
        }
        return;
      }

      function patchControlStream(ctrl) {
        if (!ctrl || ctrl.__obfInputPatched) return;
        ctrl.__obfInputPatched = true;
        ctrl.__obfLastAbs = null;

        if (typeof ctrl.trySendOn === "function") {
          var origTrySendOn = ctrl.trySendOn.bind(ctrl);
          ctrl.trySendOn = function (dc, packet) {
            if (packet && (packet.tag === "MouseScroll" || packet.tag === "MouseHorizontalScroll")) {
              if (ctrl.channel && ctrl.channel.readyState === "open") {
                return origTrySendOn(ctrl.channel, packet);
              }
              if (typeof ctrl.sendRaw === "function") {
                ctrl.sendRaw(packet);
                return;
              }
            }
            if (packet && packet.tag === "MouseMoveAbsolute" && packet.inner) {
              if (!ctrl.__obfMouseMoveAbsCtor && typeof packet.constructor === "function") {
                ctrl.__obfMouseMoveAbsCtor = packet.constructor;
              }
              var cur = packet.inner;
              var prev = ctrl.__obfLastAbs;
              if (
                prev &&
                prev.x === cur.x &&
                prev.y === cur.y &&
                prev.w === cur.referenceWidth &&
                prev.h === cur.referenceHeight
              ) {
                return;
              }
              ctrl.__obfLastAbs = {
                x: cur.x,
                y: cur.y,
                w: cur.referenceWidth,
                h: cur.referenceHeight,
              };
            }
            return origTrySendOn(dc, packet);
          };
        }

        if (typeof ctrl.send === "function") {
          var origCtrlSend = ctrl.send.bind(ctrl);
          ctrl.send = function (ev) {
            if (ev && (ev.tag === "MouseButton" || ev.tag === "MouseMoveRelative")) {
              ctrl.__obfLastAbs = null;
            }
            return origCtrlSend(ev);
          };
        }
      }

      patchControlStream(input.controlStream);
      if (input.__obfInputEnhanced) return;
      input.__obfInputEnhanced = true;

      if (typeof input.setControlStream === "function") {
        var origSetControlStream = input.setControlStream.bind(input);
        input.setControlStream = function (next) {
          patchControlStream(next);
          return origSetControlStream(next);
        };
      }

      var isMacHost = /Mac|iPhone|iPad|iPod/i.test((navigator.platform || "") + " " + (navigator.userAgent || ""));
      var lastWheelTs = 0;
      input.onMouseWheel = function (e) {
        var now = typeof performance !== "undefined" ? performance.now() : Date.now();
        var dt = now - lastWheelTs;
        lastWheelTs = now;
        var rawX = Number(e.deltaX) || (typeof e.wheelDeltaX === "number" && e.wheelDeltaX !== 0 ? -e.wheelDeltaX / 3 : 0);
        var rawY = Number(e.deltaY) || (typeof e.wheelDeltaY === "number" && e.wheelDeltaY !== 0 ? -e.wheelDeltaY / 3 : 0);
        if (rawX === 0 && rawY === 0) return;
        var mode = e.deltaMode || 0;
        var singleAxis = (rawX === 0) !== (rawY === 0);

        function scaleAxis(val) {
          if (val === 0) return 0;
          var scaled;
          if (mode === 1) {
            scaled = val * 40;
            if (dt > 40 && singleAxis && Math.abs(scaled) < 120) {
              scaled = (val > 0 ? 1 : -1) * 120;
            }
          } else if (mode === 2) {
            scaled = val * 360;
          } else if (isMacHost) {
            var looksDiscreteWheel =
              dt > 35 &&
              singleAxis &&
              Math.abs(val) >= 3 &&
              Math.abs(val) <= 20 &&
              Math.abs(val - Math.round(val)) < 0.001;
            if (looksDiscreteWheel) {
              scaled = (val > 0 ? 1 : -1) * Math.max(Math.round(Math.abs(val) * 12), 120);
            } else {
              scaled = val * 6;
            }
          } else {
            scaled = val * 1.2;
          }
          if (scaled > 32760) return 32760;
          if (scaled < -32760) return -32760;
          return scaled;
        }

        var sx = scaleAxis(rawX);
        var sy = -scaleAxis(rawY);
        if (typeof input.sendAccumulatedScroll === "function") {
          input.sendAccumulatedScroll(sx, sy);
        }
      };

      var EXTRA_CODE_VK = {
        F13: 0x7c, F14: 0x7d, F15: 0x7e, F16: 0x7f,
        F17: 0x80, F18: 0x81, F19: 0x82, F20: 0x83,
        F21: 0x84, F22: 0x85, F23: 0x86, F24: 0x87,
        NumpadEqual: 0xbb,
        NumpadComma: 0xbc,
        IntlYen: 0xdc,
        OSLeft: 0x5b,
        OSRight: 0x5c,
        Help: 0x2f,
        Clear: 0x90,
        VolumeMute: 0xad,
        VolumeDown: 0xae,
        VolumeUp: 0xaf,
      };
      var FALLBACK_KEY_VK = {
        " ": 0x20,
        Enter: 0x0d,
        Backspace: 0x08,
        Tab: 0x09,
        Escape: 0x1b,
        Delete: 0x2e,
        ArrowLeft: 0x25,
        ArrowUp: 0x26,
        ArrowRight: 0x27,
        ArrowDown: 0x28,
        Home: 0x24,
        End: 0x23,
        PageUp: 0x21,
        PageDown: 0x22,
        Insert: 0x2d,
        Shift: 0xa0,
        Control: 0xa2,
        Alt: 0xa4,
        Meta: 0x5b,
      };
      var MODIFIER_CODES = {
        ShiftLeft: 1, ShiftRight: 1,
        ControlLeft: 1, ControlRight: 1,
        AltLeft: 1, AltRight: 1,
        MetaLeft: 1, MetaRight: 1,
        OSLeft: 1, OSRight: 1,
        CapsLock: 1, NumLock: 1, ScrollLock: 1,
      };
      function readMods(e) {
        return {
          shift: Boolean(e.shiftKey),
          ctrl: Boolean(e.ctrlKey),
          alt: Boolean(e.altKey),
          meta: Boolean(e.metaKey),
        };
      }
      function resolveExtraVk(e) {
        if (e.code && Object.prototype.hasOwnProperty.call(EXTRA_CODE_VK, e.code)) {
          return EXTRA_CODE_VK[e.code];
        }
        if ((!e.code || e.code === "Unidentified") && e.key && Object.prototype.hasOwnProperty.call(FALLBACK_KEY_VK, e.key)) {
          return FALLBACK_KEY_VK[e.key];
        }
        return null;
      }

      var codeToVk = new Map();
      var extraPressed = new Map();
      var origOnKeyDown = input.onKeyDown.bind(input);
      var origOnKeyUp = input.onKeyUp.bind(input);

      input.onKeyDown = function (e) {
        if (e.isComposing || e.keyCode === 229) return;
        var mods = readMods(e);
        var keyId = e.code || e.key || "";
        var cfg = typeof input.getConfig === "function" ? input.getConfig() : null;
        if (e.repeat && !MODIFIER_CODES[e.code] && (!cfg || cfg.mouseMode !== "relative")) {
          var repeatVk = codeToVk.get(keyId);
          if (repeatVk == null) repeatVk = extraPressed.get(keyId);
          if (repeatVk != null && typeof input.sendKey === "function") {
            input.sendKey(false, repeatVk, mods);
            input.sendKey(true, repeatVk, mods);
            return;
          }
        }

        var before = input.pressedKeys ? new Set(input.pressedKeys) : null;
        origOnKeyDown(e);
        var matched = false;
        if (before && input.pressedKeys) {
          input.pressedKeys.forEach(function (vk) {
            if (!before.has(vk)) {
              codeToVk.set(keyId, vk);
              matched = true;
            }
          });
        }
        if (!matched) {
          var extraVk = resolveExtraVk(e);
          if (extraVk != null && typeof input.sendKey === "function") {
            if (!extraPressed.has(keyId) || e.repeat) {
              if (e.repeat && !MODIFIER_CODES[e.code] && (!cfg || cfg.mouseMode !== "relative")) {
                input.sendKey(false, extraVk, mods);
              }
              extraPressed.set(keyId, extraVk);
              input.sendKey(true, extraVk, mods);
            }
          }
        }
      };

      input.onKeyUp = function (e) {
        if (e.isComposing || e.keyCode === 229) return;
        var keyId = e.code || e.key || "";
        codeToVk.delete(keyId);
        origOnKeyUp(e);
        var extraVk = extraPressed.get(keyId);
        if (extraVk != null && typeof input.sendKey === "function") {
          extraPressed.delete(keyId);
          input.sendKey(false, extraVk, readMods(e));
        }
      };

      var pressedButtons = new Set();
      if (typeof input.sendMouseButton === "function") {
        var origSendMouseButton = input.sendMouseButton.bind(input);
        input.sendMouseButton = function (isDown, btn) {
          if (isDown) {
            pressedButtons.add(btn);
          } else {
            pressedButtons.delete(btn);
          }
          return origSendMouseButton(isDown, btn);
        };
      }

      if (typeof input.onMouseDown === "function") {
        var origOnMouseDown = input.onMouseDown.bind(input);
        input.onMouseDown = function (e, rect) {
          var cfg = typeof input.getConfig === "function" ? input.getConfig() : null;
          if (
            cfg &&
            cfg.mouseMode === "follow" &&
            rect &&
            typeof input.sendMousePositionClientCoordinates === "function"
          ) {
            var ctrl = input.controlStream;
            if (ctrl) ctrl.__obfLastAbs = null;
            input.sendMousePositionClientCoordinates(e.clientX, e.clientY, rect);
            if (
              ctrl &&
              ctrl.__obfMouseMoveAbsCtor &&
              ctrl.mouseAbsolute &&
              ctrl.mouseState &&
              "x" in ctrl.mouseState &&
              typeof ctrl.trySendOn === "function"
            ) {
              try {
                ctrl.trySendOn(
                  ctrl.mouseAbsolute,
                  new ctrl.__obfMouseMoveAbsCtor({
                    x: ctrl.mouseState.x,
                    y: ctrl.mouseState.y,
                    referenceWidth: ctrl.mouseState.referenceWidth,
                    referenceHeight: ctrl.mouseState.referenceHeight,
                    unused: 0,
                  }),
                );
              } catch (_e) {}
            }
          }
          return origOnMouseDown(e, rect);
        };
      }

      function releaseAllMouseButtons() {
        if (typeof input.sendMouseButton === "function" && pressedButtons.size > 0) {
          var btns = Array.from(pressedButtons);
          for (var i = 0; i < btns.length; i++) {
            input.sendMouseButton(false, btns[i]);
          }
        }
        pressedButtons.clear();
      }
      input.__obfReleaseMouseButtons = releaseAllMouseButtons;

      function releaseAllExtraAndMouse() {
        if (typeof input.sendKey === "function") {
          extraPressed.forEach(function (vk) {
            input.sendKey(false, vk, { shift: false, ctrl: false, alt: false, meta: false });
          });
        }
        extraPressed.clear();
        codeToVk.clear();
        releaseAllMouseButtons();
      }

      if (typeof input.raiseAllKeys === "function") {
        var origRaiseAllKeys = input.raiseAllKeys.bind(input);
        input.raiseAllKeys = function () {
          origRaiseAllKeys();
          releaseAllExtraAndMouse();
        };
      }

      if (!window.__obfDomInputBound) {
        window.__obfDomInputBound = true;
        window.addEventListener(
          "keydown",
          function (e) {
            var isUnblocked =
              e.code === "F11" || (e.ctrlKey && e.shiftKey && e.code === "KeyV");
            if (!isUnblocked) return;
            var curStream = window.app && typeof window.app.getStream === "function" ? window.app.getStream() : null;
            var curInput = curStream && typeof curStream.getInput === "function" ? curStream.getInput() : null;
            if (!curInput) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            curInput.onKeyDown(e);
          },
          true,
        );
        window.addEventListener(
          "compositionend",
          function (e) {
            var text = e && typeof e.data === "string" ? e.data : "";
            if (!text) return;
            var curStream = window.app && typeof window.app.getStream === "function" ? window.app.getStream() : null;
            var curInput = curStream && typeof curStream.getInput === "function" ? curStream.getInput() : null;
            if (curInput && typeof curInput.sendText === "function") {
              curInput.sendText(text);
            }
          },
          true,
        );
        window.addEventListener(
          "mouseup",
          function (e) {
            if (e.buttons === 0) {
              window.setTimeout(function () {
                var curStream = window.app && typeof window.app.getStream === "function" ? window.app.getStream() : null;
                var curInput = curStream && typeof curStream.getInput === "function" ? curStream.getInput() : null;
                if (curInput && typeof curInput.__obfReleaseMouseButtons === "function") {
                  curInput.__obfReleaseMouseButtons();
                }
              }, 0);
            }
          },
          true,
        );
        ["auxclick", "dragstart", "selectstart", "gesturestart", "gesturechange", "gestureend"].forEach(function (evName) {
          window.addEventListener(
            evName,
            function (e) {
              e.preventDefault();
            },
            { capture: true, passive: false },
          );
        });
      }
    })(0);`;

  return `(function () {
    try {
      var rawSettings = window.localStorage && window.localStorage.getItem("mlSettings");
      if (rawSettings) {
        var parsed = JSON.parse(rawSettings);
        if (parsed && parsed.videoCodec === "h264") {
          delete parsed.videoCodec;
          window.localStorage.setItem("mlSettings", JSON.stringify(parsed));
        }
      }
    } catch (_e) {}
    var css = ${JSON.stringify(css)};
    function applyStyle() {
      var target = document.head || document.documentElement;
      if (!target) return;
      var el = document.getElementById("openbitfun-rd-theme");
      if (!el) {
        el = document.createElement("style");
        el.id = "openbitfun-rd-theme";
        target.appendChild(el);
      }
      if (el.textContent !== css) el.textContent = css;
    }
    applyStyle();
    if (!document.head && document.addEventListener) {
      document.addEventListener("DOMContentLoaded", applyStyle, { once: true });
    }
    ${syncBlock}
    ${inputEnhancementBlock}
  })();`;
}

export function buildStreamReloadScript(prefs: RemoteDesktopStreamPreferences): string {
  return `(async function () {
    try {
      var url = new URL(window.location.href);
      var res = ${JSON.stringify(prefs.resolution)};
      if (res === "window") {
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        var w = Math.max(640, Math.min(3840, Math.floor((window.innerWidth * dpr) / 2) * 2));
        var h = Math.max(360, Math.min(2160, Math.floor((window.innerHeight * dpr) / 2) * 2));
        url.searchParams.set("videoSize", "custom");
        url.searchParams.set("videoSizeCustom.width", String(w));
        url.searchParams.set("videoSizeCustom.height", String(h));
      } else {
        url.searchParams.set("videoSize", res);
        url.searchParams.delete("videoSizeCustom.width");
        url.searchParams.delete("videoSizeCustom.height");
      }
      url.searchParams.set("fps", String(${prefs.fps}));
      url.searchParams.set("bitrate", String(${prefs.bitrateKbps}));
      url.searchParams.set("dataTransport", ${JSON.stringify(prefs.dataTransport ?? "auto")});
      url.searchParams.set("language", ${JSON.stringify(prefs.language)});

      // Coalesce rapid resolution / FPS / bitrate picks so two reloads never race each other.
      window.__obfPendingReloadUrl = url.toString();
      if (window.__obfStreamReloading) return;
      window.__obfStreamReloading = true;

      var app = window.app;
      var stream = app && typeof app.getStream === "function" ? app.getStream() : null;
      if (stream && typeof stream.stop === "function") {
        await Promise.race([
          stream.stop().catch(function () {}),
          new Promise(function (resolve) { window.setTimeout(resolve, 1200); }),
        ]);
      }

      // Explicitly cancel the active Sunshine session so the reload triggers a fresh /launch
      // with the updated resolution / FPS / bitrate instead of stalling on /resume.
      var hostIdRaw = url.searchParams.get("hostId");
      var hostId = hostIdRaw !== null ? Number(hostIdRaw) : NaN;
      if (Number.isFinite(hostId)) {
        await Promise.race([
          fetch("/api/host/cancel", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ host_id: hostId }),
          }).catch(function () {}),
          new Promise(function (resolve) { window.setTimeout(resolve, 1500); }),
        ]);
      }

      await new Promise(function (resolve) { window.setTimeout(resolve, 250); });
      window.location.replace(window.__obfPendingReloadUrl || url.toString());
    } catch (_e) {
      window.__obfStreamReloading = false;
    }
  })();`;
}

function buildMouseModeScript(mode: RemoteDesktopMouseMode): string {
  return `(function () {
    var app = window.app;
    if (!app || typeof app.getInputConfig !== "function" || typeof app.setInputConfig !== "function") return;
    var cfg = app.getInputConfig();
    if (!cfg) return;
    cfg.mouseMode = ${JSON.stringify(mode)};
    app.setInputConfig(cfg);
  })();`;
}

function buildTouchModeScript(mode: RemoteDesktopTouchMode): string {
  return `(function () {
    var app = window.app;
    if (!app || typeof app.getInputConfig !== "function" || typeof app.setInputConfig !== "function") return;
    var cfg = app.getInputConfig();
    if (!cfg) return;
    cfg.touchMode = ${JSON.stringify(mode)};
    app.setInputConfig(cfg);
  })();`;
}

function buildOpenKeyboardScript(): string {
  return `(function () {
    var kb = window.app && typeof window.app.getScreenKeyboard === "function" ? window.app.getScreenKeyboard() : null;
    if (kb && typeof kb.setVisible === "function") {
      kb.setVisible(true);
    }
  })();`;
}

function buildStatsToggleScript(enabled: boolean): string {
  return `(function () {
    var stats = window.app && window.app.getStream && window.app.getStream() && window.app.getStream().getStats();
    if (stats && typeof stats.setEnabled === "function") {
      stats.setEnabled(${enabled ? "true" : "false"});
    }
  })();`;
}

function buildLockMouseScript(): string {
  return `(function () {
    if (window.app && typeof window.app.requestPointerLock === "function") {
      void window.app.requestPointerLock(true);
    }
  })();`;
}

function buildShortcutScript(shortcut: RemoteDesktopShortcutId): string {
  // Win32 virtual-key codes matching Moonlight-Web `StreamKeys` (`api_bindings.ts`).
  type KeyStep = { down: boolean; key: number; shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean };
  let steps: KeyStep[];
  switch (shortcut) {
    case "win":
      steps = [
        { down: true, key: 91 },
        { down: false, key: 91 },
      ];
      break;
    case "task_manager":
      steps = [
        { down: true, key: 162, ctrl: true },
        { down: true, key: 160, ctrl: true, shift: true },
        { down: true, key: 27, ctrl: true, shift: true },
        { down: false, key: 27, ctrl: true, shift: true },
        { down: false, key: 160, ctrl: true },
        { down: false, key: 162 },
      ];
      break;
    case "alt_tab":
      steps = [
        { down: true, key: 164, alt: true },
        { down: true, key: 9, alt: true },
        { down: false, key: 9, alt: true },
        { down: false, key: 164 },
      ];
      break;
    case "print_screen":
      steps = [
        { down: true, key: 44 },
        { down: false, key: 44 },
      ];
      break;
    default:
      return "";
  }
  return `(function () {
    var stream = window.app && window.app.getStream && window.app.getStream();
    var input = stream && typeof stream.getInput === "function" ? stream.getInput() : null;
    if (!input || typeof input.sendKey !== "function") return;
    var steps = ${JSON.stringify(steps)};
    for (var i = 0; i < steps.length; i++) {
      var s = steps[i];
      input.sendKey(s.down, s.key, {
        shift: Boolean(s.shift),
        ctrl: Boolean(s.ctrl),
        alt: Boolean(s.alt),
        meta: Boolean(s.meta),
      });
    }
  })();`;
}

const RESOLUTIONS: readonly RemoteDesktopResolution[] = ["window", "720p", "1080p", "1440p", "4k"];
const FPS_OPTIONS: readonly RemoteDesktopFps[] = [15, 30, 60, 120];
const BITRATE_OPTIONS: readonly RemoteDesktopBitrateKbps[] = [2000, 4000, 8000, 15000, 30000];
const MOUSE_MODES: readonly RemoteDesktopMouseMode[] = ["follow", "relative", "localCursor"];
const GLASS_TOUCH_MODES: readonly RemoteDesktopTouchMode[] = ["pointAndDrag", "mouseRelative"];
const TABLET_TOUCH_MODES: readonly RemoteDesktopTouchMode[] = [...GLASS_TOUCH_MODES, "tablet"];
const TOUCH_MODES: readonly RemoteDesktopTouchMode[] = [...GLASS_TOUCH_MODES, "touch", "localCursor"];

function DesktopTransferProgress(): JSX.Element {
  const fraction = () => {
    const status = desktopFileStatus();
    return status && status.totalBytes > 0 ? Math.min(1, status.transferredBytes / status.totalBytes) : 0;
  };
  return (
    <If when={desktopFileStatus()}>
      {status => (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ flex: 1, minWidth: 0, height: 3, backgroundColor: palette().borderSubtle }}>
            <View style={{ height: 3, backgroundColor: palette().accent, width: `${100 * fraction()}%` }} />
          </View>
          <Text testID="rd-file-progress" style={textStyle("caption", { color: palette().textSecondary })}>
            {formatPercent(fraction())} · {formatBytes(status().transferredBytes)} / {formatBytes(status().totalBytes)}
          </Text>
        </View>
      )}
    </If>
  );
}

function DesktopTransferStrip(): JSX.Element {
  const paused = () => desktopFileStatus()?.phase === "paused";
  const active = () => desktopFileBusy() && !desktopFilePicking();
  const narrow = signal(untracked(compactLayout));
  const reveal = async () => {
    const before = desktopFileStatus();
    if (!await revealDesktopTransfer() && desktopFileStatus() === before) {
      pushToast(tr("remoteDesktop.files.revealFailed"), "error");
    }
  };
  return (
    <If when={desktopFileStatus()}>
      {status => (
        <View testID="remote-desktop-transfer"
          onLayout={event => narrow.set(event.bounds.size.width < 520)}
          style={{
            flexShrink: 0, paddingHorizontal: space.md, paddingVertical: space.xs, gap: space.xs,
            borderBottomWidth: 1, borderBottomColor: palette().borderSubtle,
            backgroundColor: palette().surfaceElevated,
          }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Icon name={desktopFileReceiving() ? "download" : "upload"} size={15}
              color={status().phase === "failed" ? palette().danger : palette().textSecondary} />
            <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
              <Text testID="rd-file-label" style={{
                ...textStyle("caption", { color: status().phase === "failed" ? palette().danger : palette().text }),
                numberOfLines: active() ? (narrow() ? 2 : 1) : 3, textOverflow: "ellipsis",
              }}>{desktopTransferLabel(status())}</Text>
              <If when={status().destinationPath}>
                {path => <Text testID="rd-file-path" style={{
                  ...textStyle("caption", { color: palette().textSecondary }),
                  numberOfLines: 2, textOverflow: "ellipsis",
                }}>{path()}</Text>}
              </If>
              <If when={!narrow() && active() && status().totalBytes > 0}>
                <DesktopTransferProgress />
              </If>
            </View>
            <If when={active()}>
              <Button testID="rd-file-pause" size="sm" variant="secondary"
                label={tr(paused() ? "remoteDesktop.files.resume" : "remoteDesktop.files.pause")}
                onPress={() => void controlDesktopTransfer(paused() ? "resume" : "pause")} />
              <Button testID="rd-file-cancel" label={tr("common.cancel")} size="sm" variant="ghost"
                onPress={() => void controlDesktopTransfer("cancel")} />
            </If>
            <If when={!desktopFileBusy()}>
              <If when={status().phase === "failed"}>
                <Button testID="rd-file-retry" label={tr("common.retry")} size="sm" variant="secondary"
                  onPress={() => void retryDesktopTransfer()} />
              </If>
              <If when={status().destinationPath}>
                <IconButton testID="rd-file-reveal" icon="folder-open" size="sm"
                  accessibilityLabel={tr("files.revealInFinder")} tooltip={tr("files.revealInFinder")}
                  onPress={() => void reveal()} />
              </If>
              <IconButton testID="rd-file-dismiss" icon="close" size="sm"
                accessibilityLabel={tr("common.dismiss")} onPress={dismissDesktopTransfer} />
            </If>
          </View>
          <If when={narrow() && active() && status().totalBytes > 0}>
            <DesktopTransferProgress />
          </If>
        </View>
      )}
    </If>
  );
}

export function RemoteDesktopSurface(props: {
  nativeWindow?: boolean;
  getHandle?: () => RemoteDesktopSurfaceWindowHandle | null;
  onClose?: () => void;
}): JSX.Element {
  const os = platform.os;
  let webViewRef: WebViewRef | undefined;
  const glass = () => remoteDesktopTransportMode() === "glass_link";
  const post = (intent: ViewerCommand) => {
    if (glass()) webViewRef?.postMessage(JSON.stringify(intent));
  };

  const displayMenuOpen = signal(false);
  const controlsMenuOpen = signal(false);
  const lockSession = signal<string | null>(null);
  const askToLock = () => {
    controlsMenuOpen.set(false);
    if (remoteDesktopCanLock()) lockSession.set(remoteDesktopSessionId());
  };
  effect(() => {
    if (!remoteDesktopCanLock() || remoteDesktopSessionId() !== lockSession()) lockSession.set(null);
  });
  const toolbarCollapsed = signal(false);
  const displayAnchor = signal<ViewRef | null>(null);
  const controlsAnchor = signal<ViewRef | null>(null);

  const isMobileSurface = () =>
    !props.nativeWindow &&
    (compactLayout() || controllerPort()?.kind === "native" || os === "ios" || os === "android" || platform.name === "harmonyos");
  const compactToolbar = () => isMobileSurface() && compactLayout();
  const useNativeWindowMenu = () => Boolean(props.nativeWindow) && desktopMenusAvailable;

  // Android's native menu takes focus from the page. WebViewRef.focus() can
  // only focus its NSH wrapper. Keep hardware input in the viewport until
  // the user touches the page or opens another menu.
  let viewport: ViewRef | undefined;
  const keySession = signal<string | null>(null);
  const androidViewport = () => os === "android" && controllerPort()?.kind === "native" &&
    remoteDesktopOpen() && glass() && !remoteDesktopViewOnly() &&
    remoteDesktopPhase() === "connected" && !remoteDesktopReconnecting();
  const captureViewportKeys = () => androidViewport() && !!keySession() &&
    keySession() === remoteDesktopSessionId() && lifecycle() === "active" &&
    !controlsMenuOpen() && !displayMenuOpen() && !lockSession() && keyboardFrame().height === 0;
  const forwardViewportKey = (event: KeyEvent, down: boolean) => {
    if (!captureViewportKeys() || !event.defaultPrevented || event.isComposing) return;
    if (event.cancelled) return post({ type: "release" });
    const m = event.modifiers;
    post({
      type: "hardwareKey", down, key: event.key, code: event.code, repeat: event.repeat,
      ctrlKey: m.control, shiftKey: m.shift, altKey: m.alt, metaKey: m.platform,
    });
  };
  const viewportKeys = os !== "android" ? {} : {
    ref: (node: ViewRef) => { viewport = node; },
    onFocus: () => { if (androidViewport()) keySession.set(remoteDesktopSessionId()); },
    onBlur: () => {
      if (captureViewportKeys()) post({ type: "release" });
      keySession.set(null);
    },
    onKeyDown: (event: KeyEvent) => forwardViewportKey(event, true),
    onKeyUp: (event: KeyEvent) => forwardViewportKey(event, false),
  };

  const unregisterEsc = registerEscapeDismiss(() => {
    if (displayMenuOpen()) {
      displayMenuOpen.set(false);
      return true;
    }
    if (controlsMenuOpen()) {
      controlsMenuOpen.set(false);
      return true;
    }
    return false;
  });

  const focusRemoteViewport = () => {
    webViewRef?.injectJavaScript(
      `(function(){try{window.focus();var i=document.getElementById("input");if(i)i.focus();}catch(_e){}})();`,
    );
  };

  const prevBridge = installRemoteDesktopWebViewBridge({
    sendViewerCommand: post,
    reloadStream: prefs => {
      webViewRef?.injectJavaScript(buildStreamReloadScript(prefs));
    },
    setMouseMode: mode => {
      if (glass()) return post({ type: "mouse", mode });
      webViewRef?.injectJavaScript(buildMouseModeScript(mode));
      focusRemoteViewport();
    },
    setTouchMode: mode => {
      if (glass()) return post({ type: "touch", mode });
      webViewRef?.injectJavaScript(buildTouchModeScript(mode));
    },
    openKeyboard: () => {
      if (glass()) {
        if (os === "android") webViewRef?.focus();
        return post({ type: "keyboard" });
      }
      webViewRef?.injectJavaScript(buildOpenKeyboardScript());
    },
    setShowStats: enabled => {
      if (glass()) return post({ type: "stats", enabled });
      webViewRef?.injectJavaScript(buildStatsToggleScript(enabled));
      focusRemoteViewport();
    },
    lockMouse: () => {
      if (glass()) return post({ type: "lock" });
      webViewRef?.injectJavaScript(buildLockMouseScript());
    },
    sendShortcut: shortcut => {
      if (glass()) return post({ type: "shortcut", action: shortcut });
      webViewRef?.injectJavaScript(buildShortcutScript(shortcut));
      focusRemoteViewport();
    },
  });

  // Live-sync OpenBitFun theme changes into the running Moonlight-Web viewport.
  effect(() => {
    if (glass()) return;
    const p = palette();
    const url = remoteDesktopViewerUrl();
    if (!url || !webViewRef) return;
    webViewRef.injectJavaScript(buildMoonlightThemeScript(p));
  });

  cleanup(() => {
    unregisterEsc();
    installRemoteDesktopWebViewBridge(prevBridge);
  });

  const isFullscreen = () => props.getHandle?.()?.isFullscreen() ?? false;
  const hasWindowsTitleBar = () => Boolean(props.nativeWindow) && os === "windows" && !isFullscreen();
  const leftInset = () => {
    if (isMobileSurface()) return Math.max(space.sm, safeArea().left + space.xs);
    if (!props.nativeWindow || os !== "macos" || isFullscreen()) return space.md;
    const left = props.getHandle?.()?.titleBarLeft() ?? 0;
    return left > 0 ? Math.max(layout.trafficLightInset, Math.ceil(left) + space.sm) : layout.trafficLightInset;
  };
  const rightInset = () => {
    if (isMobileSurface()) return Math.max(space.sm, safeArea().right + space.xs);
    if (!props.nativeWindow || os === "macos" || hasWindowsTitleBar()) return space.md;
    const right = props.getHandle?.()?.titleBarRight() ?? 0;
    return right > 0 ? Math.max(space.md, Math.ceil(right) + space.sm) : space.md;
  };
  const topSafeInset = () => (isMobileSurface() ? safeArea().top : 0);
  // Keep the desktop at its original scale when typing. WKWebView exposes
  // the occluded area through visualViewport. Android's edge-to-edge activity
  // reports it to NSH instead, including the gesture bar we already reserve.
  const bottomSafeInset = () => {
    if (!isMobileSurface()) return 0;
    return os === "android" || platform.name === "harmonyos" ? safeArea().bottom : 0;
  };
  const syncKeyboardInset = () => {
    if (os !== "android" || !glass()) return;
    post({ type: "keyboardInset", bottom: Math.max(0, keyboardFrame().height - bottomSafeInset()) });
  };
  effect(syncKeyboardInset);

  const windowTitle = () => {
    const name = remoteDesktopTarget()?.deviceName?.trim();
    return name ? `${name} · ${tr("device.remoteDesktop")}` : tr("device.remoteDesktop");
  };

  const handleClose = () => {
    if (props.onClose) {
      props.onClose();
    } else {
      void closeRemoteDesktop();
    }
  };

  const handleReconnect = () => {
    const t = remoteDesktopTarget();
    if (t) void openRemoteDesktop(t.deviceId, t.deviceName, { forceReconnect: true });
  };
  const handleViewOnly = () => {
    const t = remoteDesktopTarget();
    if (t) void openRemoteDesktop(t.deviceId, t.deviceName, { viewOnly: true });
  };

  const displayTriggerLabel = () => {
    const res = resolutionShortLabel(remoteDesktopResolution());
    const fps = remoteDesktopFps();
    if (isMobileSurface()) {
      return `${res} · ${fps}`;
    }
    return `${res} · ${fps}fps · ${bitrateShortLabel(remoteDesktopBitrateKbps())}`;
  };

  const monitors = () => glass() && (remoteDesktopDisplays().length > 1 || remoteDesktopPhase() === "select_display")
    ? remoteDesktopDisplays().map((d, i) => ({
        id: "rd-monitor-" + d.id,
        label: tr("remoteDesktop.monitor", { index: String(i + 1) }) + "  " + d.name,
        checked: remoteDesktopPhase() !== "select_display" && remoteDesktopActiveDisplay() === d.id,
        onSelect: () => {
          displayMenuOpen.set(false);
          switchRemoteDesktopDisplay(d.id);
        },
      })) : [];

  const displayNativeMenuItems = (): MenuItem[] => [
    ...monitors(),
    { label: tr("remoteDesktop.resolution"), disabled: true },
    ...RESOLUTIONS.map(res => ({
      label: resolutionMenuLabel(res),
      checked: remoteDesktopResolution() === res,
      onSelect: () => setRemoteDesktopResolution(res),
    })),
    { type: "separator" },
    { label: tr("remoteDesktop.fps"), disabled: true },
    ...FPS_OPTIONS.map(fps => ({
      label: `${fps} fps`,
      checked: remoteDesktopFps() === fps,
      onSelect: () => setRemoteDesktopFps(fps),
    })),
    { type: "separator" },
    { label: tr("remoteDesktop.bitrate"), disabled: true },
    ...BITRATE_OPTIONS.map(kbps => ({
      label: bitrateMenuLabel(kbps),
      checked: remoteDesktopBitrateKbps() === kbps,
      onSelect: () => setRemoteDesktopBitrateKbps(kbps),
    })),
  ];

  const displayDropdownItems = (): DropdownMenuItem[] => [
    ...monitors().map(item => ({ ...item, active: item.checked })),
    { id: "rd-hdr-res", label: tr("remoteDesktop.resolution"), header: true },
    ...RESOLUTIONS.map(res => ({
      id: `rd-res-${res}`,
      label: resolutionMenuLabel(res),
      active: remoteDesktopResolution() === res,
      onSelect: () => {
        displayMenuOpen.set(false);
        setRemoteDesktopResolution(res);
      },
    })),
    { id: "rd-hdr-fps", label: tr("remoteDesktop.fps"), header: true, separator: true },
    ...FPS_OPTIONS.map(fps => ({
      id: `rd-fps-${fps}`,
      label: `${fps} fps`,
      active: remoteDesktopFps() === fps,
      onSelect: () => {
        displayMenuOpen.set(false);
        setRemoteDesktopFps(fps);
      },
    })),
    { id: "rd-hdr-bitrate", label: tr("remoteDesktop.bitrate"), header: true, separator: true },
    ...BITRATE_OPTIONS.map(kbps => ({
      id: `rd-bitrate-${kbps}`,
      label: bitrateMenuLabel(kbps),
      active: remoteDesktopBitrateKbps() === kbps,
      onSelect: () => {
        displayMenuOpen.set(false);
        setRemoteDesktopBitrateKbps(kbps);
      },
    })),
  ];

  const sessionLabel = () => [
    routeTierLabel(remoteDesktopRouteTier()),
    tr(remoteDesktopViewOnly() ? "remoteDesktop.viewOnly" : "remoteDesktop.controlMode"),
  ].join(" · ");
  const statsItem = () => ({
    id: "rd-show-stats", label: tr("remoteDesktop.showStats"),
    checked: remoteDesktopShowStats(), onSelect: toggleRemoteDesktopStats,
  });
  const reconnectItem = () => ({
    id: "rd-reconnect", label: tr("remoteDesktop.reconnect"), checked: false, onSelect: handleReconnect,
  });
  const mediaControls = () => glass() ? [
    {
      id: "rd-view-only", label: tr("remoteDesktop.viewOnly"),
      checked: remoteDesktopViewOnly(), onSelect: switchRemoteDesktopAccess,
    },
    {
      id: "rd-audio", label: tr("remoteDesktop.audio"),
      checked: remoteDesktopAudio(), onSelect: toggleRemoteDesktopAudio,
    },
    {
      id: "rd-fit", label: tr("remoteDesktop.fit"),
      checked: false, onSelect: () => post({ type: "resetZoom" }),
    },
    ...(remoteDesktopViewOnly() ? [statsItem(), reconnectItem()] : []),
  ] : [];

  const transferItems = () => {
    const endpoint = desktopFileEndpoint();
    if (!endpoint || remoteDesktopPhase() !== "connected" || remoteDesktopViewOnly()) return [];
    const pick = (kind: "file" | "folder" | "photo" | "receive") => () => {
      controlsMenuOpen.set(false);
      void startDesktopTransfer(kind);
    };
    return [
      { id: "rd-file-send", label: tr("remoteDesktop.files.send"), icon: "upload" as const, onSelect: pick("file") },
      "files" in endpoint
        ? { id: "rd-file-photo", label: tr("remoteDesktop.files.photo"), icon: "image" as const, onSelect: pick("photo") }
        : { id: "rd-file-folder", label: tr("remoteDesktop.files.folder"), icon: "folder-open" as const, onSelect: pick("folder") },
      { id: "rd-file-receive", label: tr("remoteDesktop.files.receive"), icon: "download" as const, onSelect: pick("receive") },
    ].map(item => ({ ...item, testID: item.id, disabled: desktopFileBusy() }));
  };

  const fileMenu = (): MenuItem[] => transferItems().map(({ label, disabled, onSelect }) => ({ label, disabled, onSelect }));

  const shortcutItem = (action: RemoteDesktopShortcutId, label: string) => ({
    id: "rd-key-" + action,
    testID: "rd-key-" + action,
    label,
    onSelect: () => {
      controlsMenuOpen.set(false);
      if (androidViewport()) viewport?.focus();
      sendRemoteDesktopShortcut(action);
    },
  });
  const shortcuts = (pasteInClipboardSection = false) => {
    const mac = glass() && remoteDesktopPlatform() === "macos";
    const items: [RemoteDesktopShortcutId, string][] = [
      ["win", mac ? "Mission Control" : tr("remoteDesktop.shortcut.win")],
      ["task_manager", mac ? "⌘ ⌥ Esc" : tr("remoteDesktop.shortcut.taskManager")],
      ["alt_tab", mac ? "⌘ Tab" : tr("remoteDesktop.shortcut.altTab")],
      ["print_screen", mac ? "⌘ ⇧ 3" : tr("remoteDesktop.shortcut.printScreen")],
    ];
    if (glass()) items.push(
      ["copy", tr("common.copy")], ["paste", tr("common.paste")],
      ["select_all", mac ? "⌘ A" : "Ctrl+A"], ["undo", mac ? "⌘ Z" : "Ctrl+Z"],
      ["run", mac ? "⌘ Space" : "Win+R"], ["desktop", mac ? "F11" : "Win+D"],
      ["escape", "Esc"], ["tab", "Tab"], ["delete", "Del"],
    );
    return items
      .filter(([action]) => action !== "paste" || !pasteInClipboardSection)
      .map(([action, label]) => shortcutItem(action, label));
  };

  const interactiveNativeMenuItems = (): MenuItem[] => [
    ...(transferItems().length ? [{ label: tr("remoteDesktop.files.title"), submenu: fileMenu() }] : []),
    { label: tr("remoteDesktop.mouseMode"), disabled: true },
    ...MOUSE_MODES.map(mode => ({
      label: mouseModeLabel(mode),
      checked: remoteDesktopMouseMode() === mode,
      onSelect: () => setRemoteDesktopMouseMode(mode),
    })),
    { type: "separator" },
    {
      label: tr("remoteDesktop.lockMouse"),
      onSelect: () => lockRemoteDesktopMouse(),
    },
    {
      label: tr("remoteDesktop.clipboardSync"),
      checked: remoteDesktopClipboardSync(),
      onSelect: () => toggleRemoteDesktopClipboardSync(),
    },
    statsItem(),
    {
      label: tr("remoteDesktop.shortcuts"),
      submenu: shortcuts(),
    },
    ...(remoteDesktopHostAllowUnlock() && (!glass() || remoteDesktopHostScreenLocked())
      ? [
          { type: "separator" as const },
          {
            label: tr("remoteDesktop.unlockDevice"),
            onSelect: () => void unlockRemoteDesktop(),
          },
        ]
      : []),
    { type: "separator" },
    reconnectItem(),
    ...(remoteDesktopCanLock() ? [{
      label: tr("remoteDesktop.lockAndDisconnect"), onSelect: askToLock, disabled: remoteDesktopLocking(),
    }] : []),
  ];

  const controlsNativeMenuItems = (): MenuItem[] => [
    ...(glass() ? [{ label: sessionLabel(), disabled: true }] : []),
    ...mediaControls(),
    ...(remoteDesktopViewOnly() ? [] : interactiveNativeMenuItems()),
  ];

  const controlsDropdownItems = (): DropdownMenuItem[] => {
    const mobile = isMobileSurface();
    const items: DropdownMenuItem[] = mediaControls().map(item => ({
      ...item,
      testID: item.id,
      active: item.checked,
      onSelect: () => { controlsMenuOpen.set(false); item.onSelect(); },
    }));
    if (glass()) items.unshift({ id: "rd-session-mode", label: sessionLabel(), header: true });
    if (remoteDesktopViewOnly()) return items;
    // Keep the explicit send action in the first phone viewport, even when
    // the host offers both file transfers and unlocking.
    const phonePaste = mobile && controllerPort()?.kind === "native" && glass() && remoteDesktopClipboardSync();
    const clipboardItem: DropdownMenuItem = {
      id: "rd-clipboard-sync",
      testID: "rd-clipboard-sync",
      label: tr("remoteDesktop.clipboardSync"),
      active: remoteDesktopClipboardSync(),
      onSelect: () => {
        controlsMenuOpen.set(false);
        toggleRemoteDesktopClipboardSync();
      },
    };
    if (mobile) items.push(clipboardItem);
    if (phonePaste) items.push(shortcutItem("paste", tr("remoteDesktop.pastePhoneClipboard")));
    items.push(...transferItems());
    if (mobile) {
      // Glass maps the two additional Moonlight modes to its direct and trackpad gestures.
      const selected = remoteDesktopTouchMode();
      const active = !glass() ? selected
        : selected === "touch" ? "pointAndDrag" : selected === "localCursor" ? "mouseRelative" : selected;
      items.push(
        { id: "rd-hdr-touch", label: tr("remoteDesktop.touchMode"), header: true },
        ...(glass() ? (remoteDesktopNativeTouch() ? TABLET_TOUCH_MODES : GLASS_TOUCH_MODES) : TOUCH_MODES).map(mode => ({
          id: `rd-touch-${mode}`,
          testID: `rd-touch-${mode}`,
          label: touchModeLabel(mode),
          active: active === mode,
          onSelect: () => {
            controlsMenuOpen.set(false);
            setRemoteDesktopTouchMode(mode);
          },
        })),
        {
          id: "rd-open-keyboard",
          label: tr("remoteDesktop.keyboard"),
          icon: "keyboard",
          separator: true,
          onSelect: () => {
            controlsMenuOpen.set(false);
            openRemoteDesktopKeyboard();
          },
        },
      );
    } else {
      items.push(
        { id: "rd-hdr-mouse", label: tr("remoteDesktop.mouseMode"), header: true },
        ...MOUSE_MODES.map(mode => ({
          id: `rd-mouse-${mode}`,
          label: mouseModeLabel(mode),
          active: remoteDesktopMouseMode() === mode,
          onSelect: () => {
            controlsMenuOpen.set(false);
            setRemoteDesktopMouseMode(mode);
          },
        })),
        {
          id: "rd-lock-mouse",
          label: tr("remoteDesktop.lockMouse"),
          separator: true,
          onSelect: () => {
            controlsMenuOpen.set(false);
            lockRemoteDesktopMouse();
          },
        },
      );
    }

    if (remoteDesktopHostAllowUnlock() && (!glass() || remoteDesktopHostScreenLocked())) {
      items.push({
        id: "rd-unlock-device",
        label: tr("remoteDesktop.unlockDevice"),
        icon: "key",
        separator: mobile,
        onSelect: () => {
          controlsMenuOpen.set(false);
          void unlockRemoteDesktop();
        },
      });
    }

    if (remoteDesktopCanLock()) {
      items.push({
        id: "rd-lock-and-disconnect", testID: "rd-lock-and-disconnect",
        label: tr("remoteDesktop.lockAndDisconnect"), separator: true,
        disabled: remoteDesktopLocking(), onSelect: askToLock,
      });
    }
    if (!mobile) items.push(clipboardItem);
    items.push(
      {
        id: "rd-show-stats",
        label: tr("remoteDesktop.showStats"),
        active: remoteDesktopShowStats(),
        onSelect: () => {
          controlsMenuOpen.set(false);
          toggleRemoteDesktopStats();
        },
      },
      { id: "rd-hdr-shortcuts", label: tr("remoteDesktop.shortcuts"), header: true, separator: true },
      ...shortcuts(phonePaste),
    );

    if (mobile) {
      items.push({
        id: "rd-hide-toolbar",
        label: tr("remoteDesktop.hideToolbar"),
        icon: "chevron-up",
        separator: true,
        onSelect: () => {
          controlsMenuOpen.set(false);
          toolbarCollapsed.set(true);
        },
      });
    }

    items.push({
      id: "rd-reconnect",
      label: tr("remoteDesktop.reconnect"),
      icon: "refresh",
      separator: !mobile,
      onSelect: () => {
        controlsMenuOpen.set(false);
        handleReconnect();
      },
    });
    return items;
  };

  const dismissViewerKeyboard = () => {
    if (!isMobileSurface() || !glass()) return;
    post({ type: "keyboard", visible: false });
    // Blurring the DOM input alone can leave Gboard covering the sheet.
    if (keyboardFrame().height > 0) {
      webViewRef?.blur();
      Keyboard.dismiss();
    }
  };

  const openDisplayMenu = () => {
    if (useNativeWindowMenu()) {
      void Menu.popup(displayNativeMenuItems());
      return;
    }
    dismissViewerKeyboard();
    controlsMenuOpen.set(false);
    displayMenuOpen.update(v => !v);
  };

  const openControlsMenu = () => {
    if (useNativeWindowMenu()) {
      void Menu.popup(controlsNativeMenuItems());
      return;
    }
    dismissViewerKeyboard();
    displayMenuOpen.set(false);
    controlsMenuOpen.update(v => !v);
  };

  const initialShim = () =>
    buildMoonlightThemeScript(untracked(palette), {
      mouseMode: untracked(remoteDesktopMouseMode),
      touchMode: untracked(remoteDesktopTouchMode),
      showStats: untracked(remoteDesktopShowStats),
    });

  return (
    <View
      testID="remote-desktop-surface"
      accessibilityLabel="remote-desktop-surface"
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        flexDirection: "column",
        paddingTop: toolbarCollapsed() && remoteDesktopPhase() === "connected" ? topSafeInset() : 0,
        paddingBottom: bottomSafeInset(),
        backgroundColor: palette().canvas,
      }}
    >
      <If when={hasWindowsTitleBar()}>
        <WindowsChromeTitleBar
          testID="remote-desktop-windows-title-bar"
          title={windowTitle}
        />
      </If>

      {/* Compact top control toolbar (also acts as macOS window drag strip; collapsible on mobile) */}
      <If when={!toolbarCollapsed() || remoteDesktopPhase() !== "connected"}>
        <View
          testID="remote-desktop-toolbar"
          desktop={props.nativeWindow && !hasWindowsTitleBar() ? { windowDrag: true } : undefined}
          style={{
            minHeight: layout.topBarHeight + topSafeInset(),
            flexShrink: 0,
            paddingTop: topSafeInset(),
            paddingLeft: leftInset(),
            paddingRight: rightInset(),
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            backgroundColor: palette().chromeBg,
            borderBottomWidth: 1,
            borderBottomColor: palette().borderSubtle,
            gap: space.xs,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1, minWidth: 0 }}>
            <If when={!compactToolbar()}>
              <Icon name="monitor" size={14} color={palette().textSecondary} />
            </If>
            <Text
              style={{
                ...textStyle("label", { color: palette().text }),
                fontWeight: uiFontWeight("600"),
                flexShrink: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {remoteDesktopTarget()?.deviceName ?? tr("device.remoteDesktop")}
            </Text>
            <If when={remoteDesktopViewOnly()}>
              <View testID="remote-desktop-view-only" style={{ flexShrink: 0 }}>
                <Badge label={tr("remoteDesktop.viewOnly")} tone="accent" size={isMobileSurface() ? "xs" : "sm"} />
              </View>
            </If>
            <If when={(!compactToolbar() || !remoteDesktopViewOnly()) &&
              (!isMobileSurface() || remoteDesktopRouteTier() !== "unknown")}>
              <Badge
                label={routeTierLabel(remoteDesktopRouteTier())}
                tone={routeTierTone(remoteDesktopRouteTier())}
                size={isMobileSurface() ? "xs" : "sm"}
              />
            </If>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
            <If when={remoteDesktopPhase() === "connected" && !remoteDesktopViewOnly() &&
              remoteDesktopHostAllowUnlock() && remoteDesktopHostScreenLocked()}>
              <If when={compactToolbar()} else={
                <Button
                  testID="remote-desktop-unlock-button"
                  label={tr("remoteDesktop.unlockDevice")}
                  leadingIcon="key"
                  variant="secondary"
                  size="sm"
                  loading={remoteDesktopUnlocking()}
                  onPress={() => void unlockRemoteDesktop()}
                />
              }>
                <IconButton
                  testID="remote-desktop-unlock-button"
                  icon="key"
                  size="sm"
                  loading={remoteDesktopUnlocking()}
                  accessibilityLabel={tr("remoteDesktop.unlockDevice")}
                  tooltip={tr("remoteDesktop.unlockDevice")}
                  onPress={() => void unlockRemoteDesktop()}
                />
              </If>
            </If>

            <If when={isMobileSurface() && !remoteDesktopViewOnly() && !remoteDesktopViewerKeyboardVisible() && remoteDesktopPhase() === "connected"}>
              <IconButton
                testID="remote-desktop-keyboard-button"
                icon="keyboard"
                size="sm"
                accessibilityLabel={tr("remoteDesktop.keyboard")}
                tooltip={tr("remoteDesktop.keyboard")}
                onPress={() => openRemoteDesktopKeyboard()}
              />
            </If>

            <If when={useNativeWindowMenu() && transferItems().length > 0}>
              <IconButton
                testID="remote-desktop-files"
                icon="files"
                size="sm"
                disabled={desktopFileBusy()}
                accessibilityLabel={tr("remoteDesktop.files.title")}
                tooltip={tr("remoteDesktop.files.title")}
                onPress={() => void Menu.popup(fileMenu())}
              />
            </If>
            <View ref={node => displayAnchor.set(node)}>
              <If when={compactToolbar()} else={
                <Button
                  testID="remote-desktop-display-menu"
                  label={displayTriggerLabel()}
                  variant="ghost"
                  size="sm"
                  trailingIcon="chevron-down"
                  tooltip={tr("remoteDesktop.displaySettings")}
                  accessibilityLabel={tr("remoteDesktop.displaySettings")}
                  onPress={openDisplayMenu}
                />
              }>
                <IconButton
                  testID="remote-desktop-display-menu"
                  icon="monitor"
                  size="sm"
                  tooltip={tr("remoteDesktop.displaySettings")}
                  accessibilityLabel={tr("remoteDesktop.displaySettings")}
                  onPress={openDisplayMenu}
                />
              </If>
            </View>
            <If when={!useNativeWindowMenu()}>
              <DropdownMenu
                open={displayMenuOpen()}
                anchor={displayAnchor()}
                align="end"
                onClose={() => displayMenuOpen.set(false)}
                items={displayDropdownItems()}
              />
            </If>

            <View ref={node => controlsAnchor.set(node)}>
              <IconButton
                testID="remote-desktop-controls-menu"
                icon="sliders"
                size="sm"
                accessibilityLabel={tr("remoteDesktop.controls")}
                tooltip={tr("remoteDesktop.controls")}
                onPress={openControlsMenu}
              />
            </View>
            <If when={!useNativeWindowMenu()}>
              <DropdownMenu
                open={controlsMenuOpen()}
                anchor={controlsAnchor()}
                align="end"
                onClose={() => controlsMenuOpen.set(false)}
                items={controlsDropdownItems()}
              />
            </If>

            <If when={Boolean(props.nativeWindow)}>
              <IconButton
                icon="maximize"
                size="sm"
                accessibilityLabel={tr("shell.menu.zoom")}
                onPress={() => props.getHandle?.()?.toggleFullscreen()}
              />
            </If>

            <If when={compactToolbar()} else={
              <Button
                label={tr("remoteDesktop.disconnect")}
                variant="danger"
                size="sm"
                onPress={handleClose}
              />
            }>
              <IconButton
                testID="remote-desktop-disconnect"
                icon="close"
                size="sm"
                tone="danger"
                accessibilityLabel={tr("remoteDesktop.disconnect")}
                tooltip={tr("remoteDesktop.disconnect")}
                onPress={handleClose}
              />
            </If>
          </View>
        </View>
      </If>

      <DesktopTransferStrip />
      <If when={remoteDesktopPhase() === "connected" && remoteDesktopRouteTier() === "relayed_server"}>
        <View
          style={{
            flexShrink: 0,
            paddingVertical: space.xs,
            paddingLeft: isMobileSurface() ? leftInset() : space.md,
            paddingRight: isMobileSurface() ? rightInset() : space.md,
            backgroundColor: palette().surfaceElevated,
            borderBottomWidth: 1,
            borderBottomColor: palette().borderSubtle,
          }}
        >
          <Text
            testID="remote-desktop-relay-notice"
            style={{ ...textStyle("caption", { color: palette().textSecondary }), textAlign: "center" }}
          >
            {tr("remoteDesktop.relayedServerNotice")}
          </Text>
        </View>
      </If>

      <ModalDialog
        open={lockSession() !== null}
        title={tr("remoteDesktop.lockAndDisconnect")}
        size="sm"
        accessibilityLabel="remote-lock-confirmation"
        onClose={() => lockSession.set(null)}
        footer={
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm }}>
            <Button testID="rd-lock-cancel" label={tr("common.cancel")} size="sm"
              variant="ghost" onPress={() => lockSession.set(null)} />
            <Button testID="rd-lock-confirm" label={tr("remoteDesktop.lockAndDisconnect")}
              variant="primary" size="sm" loading={remoteDesktopLocking()}
              disabled={!remoteDesktopCanLock() || remoteDesktopLocking()}
              onPress={() => {
                const id = lockSession();
                lockSession.set(null);
                if (id) void lockAndDisconnect(id);
              }} />
          </View>
        }
      >
        <Text style={textStyle("body")}>
          {tr("remoteDesktop.lockConfirm", { device: remoteDesktopTarget()?.deviceName || tr("device.remoteDesktop") })}
        </Text>
      </ModalDialog>

      {/* The bootstrap fragment stays inside a private, loopback-only document. */}
      <View
        {...viewportKeys}
        focusable={androidViewport() || undefined}
        captureKeys={captureViewportKeys() ? "all" : undefined}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          position: "relative",
          backgroundColor: palette().canvas,
        }}
      >
        <If when={remoteDesktopViewerUrl()}>
          {url => (
            <WebView
              ref={node => {
                webViewRef = node;
              }}
              accessibilityLabel="remote-desktop-webview"
              src={url()}
              allowNavigation={["127.0.0.1"]}
              javaScriptEnabled={true}
              incognito={true}
              scrollable={false}
              injectedJavaScriptBeforeContentLoaded={glass() ? undefined : initialShim()}
              onMessage={event => receiveRemoteDesktopViewerEvent(event.data)}
              onError={() => {
                if (remoteDesktopViewerUrl() === url()) failRemoteDesktopViewer("viewer_load_failed");
              }}
              onLoad={() => {
                if (glass()) {
                  syncKeyboardInset();
                  return post({ type: "state" });
                }
                webViewRef?.injectJavaScript(
                  buildMoonlightThemeScript(untracked(palette), {
                    mouseMode: untracked(remoteDesktopMouseMode),
                    touchMode: untracked(remoteDesktopTouchMode),
                    showStats: untracked(remoteDesktopShowStats),
                  }),
                );
              }}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                alignSelf: "stretch",
                backgroundColor: palette().canvas,
              }}
            />
          )}
        </If>

        {/* Floating restore pill when mobile user collapses the top toolbar for full-screen landscape control */}
        <If when={toolbarCollapsed() && remoteDesktopPhase() === "connected"}>
          <View
            style={{
              position: "absolute",
              top: space.xs,
              right: rightInset(),
              zIndex: 10,
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              padding: space.xs,
              borderRadius: radii.pill,
              backgroundColor: palette().glassOverlayBg,
              borderWidth: 1,
              borderColor: palette().borderSubtle,
              boxShadow: elevationShadow(2),
            }}
          >
            <If when={!remoteDesktopViewOnly() && !remoteDesktopViewerKeyboardVisible()}>
              <IconButton
                icon="keyboard"
                size="sm"
                accessibilityLabel={tr("remoteDesktop.keyboard")}
                onPress={() => openRemoteDesktopKeyboard()}
              />
            </If>
            <IconButton
              testID="remote-desktop-show-toolbar"
              icon="chevron-down"
              size="sm"
              accessibilityLabel={tr("remoteDesktop.showToolbar")}
              onPress={() => toolbarCollapsed.set(false)}
            />
          </View>
        </If>

        <If when={remoteDesktopPhase() === "connecting" || remoteDesktopPhase() === "select_display" || remoteDesktopPhase() === "error"}>
          <View
            accessibilityLabel={`remote-desktop-state-${remoteDesktopPhase()}`}
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              bottom: 0,
              alignItems: "center",
              justifyContent: "center",
              gap: space.md,
              padding: space.xxl,
              backgroundColor: palette().canvas,
            }}
          >
            <If when={remoteDesktopPhase() === "connecting"}>
              <Spinner size={18} />
              <Text style={{ ...textStyle("body", { color: palette().text }) }}>
                {tr(remoteDesktopReconnecting() ? "remoteDesktop.reconnecting" : "remoteDesktop.connecting", {
                  device: remoteDesktopTarget()?.deviceName ?? "",
                })}
              </Text>
              <Text style={{ ...textStyle("caption", { color: palette().textMuted }) }}>
                {`${displayTriggerLabel()} · ${routeTierLabel(remoteDesktopRouteTier())}`}
              </Text>
            </If>

            <If when={remoteDesktopPhase() === "select_display"}>
              <Text style={{ ...textStyle("sectionTitle", { color: palette().text }) }}>
                {tr("remoteDesktop.displayLost")}
              </Text>
              <Text style={{ ...textStyle("body", { color: palette().textSecondary }), maxWidth: 420, textAlign: "center" }}>
                {tr(remoteDesktopDisplays().length ? "remoteDesktop.displayLostHint" : "remoteDesktop.noDisplays")}
              </Text>
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <If when={remoteDesktopDisplays().length > 0}>
                  <Button
                    testID="remote-desktop-select-monitor"
                    label={tr("remoteDesktop.selectDisplay")}
                    variant="primary"
                    size="sm"
                    onPress={openDisplayMenu}
                  />
                </If>
                <Button
                  label={tr("remoteDesktop.disconnect")}
                  variant="ghost"
                  size="sm"
                  onPress={handleClose}
                />
              </View>
            </If>

            <If when={remoteDesktopPhase() === "error"}>
              <Text style={{ ...textStyle("sectionTitle", { color: palette().text }) }}>
                {tr("remoteDesktop.connectFailed")}
              </Text>
              <Text
                style={{
                  ...textStyle("body", { color: palette().textSecondary }),
                  textAlign: "center",
                  maxWidth: 460,
                }}
              >
                {remoteDesktopError() ?? tr("error.unsupported")}
              </Text>
              <View style={{ flexDirection: "row", justifyContent: "center", flexWrap: "wrap", gap: space.sm }}>
                <Button
                  label={tr("shell.retryNow")}
                  variant="primary"
                  size="sm"
                  onPress={handleReconnect}
                />
                <If when={remoteDesktopInputUnavailable() && !remoteDesktopViewOnly()}>
                  <Button
                    testID="remote-desktop-retry-view-only"
                    label={tr("remoteDesktop.viewOnly")}
                    variant="secondary"
                    size="sm"
                    onPress={handleViewOnly}
                  />
                </If>
                <Button
                  label={tr("remoteDesktop.disconnect")}
                  variant="ghost"
                  size="sm"
                  onPress={handleClose}
                />
              </View>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

/**
 * Full-viewport fallback overlay rendered inside `App.tsx` ONLY on surfaces without
 * multi-window support (Mobile NSH and Browser web controller). On Desktop NSH,
 * `startRemoteDesktopWindow` opens a dedicated standalone OS window instead.
 */
export function RemoteDesktopOverlay(): JSX.Element {
  return (
    <If when={remoteDesktopOpen() && !remoteDesktopNativeWindowAvailable()}>
      <View
        testID="remote-desktop-overlay"
        accessibilityLabel="remote-desktop-overlay"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 90,
          flexDirection: "column",
          backgroundColor: palette().canvas,
        }}
      >
        <RemoteDesktopSurface />
      </View>
    </If>
  );
}

function IncomingSessionRow(props: { session: RemoteDesktopHostSessionInfo }) {
  const pending = signal(false);
  const name = () => props.session.controllerName || tr("device.remoteDesktop");
  const access = () => props.session.viewOnly === true ? tr("remoteDesktop.viewOnly")
    : props.session.viewOnly === false ? tr("remoteDesktop.controlMode") : tr("common.connected");
  async function disconnect() {
    if (pending()) return;
    pending.set(true);
    try {
      await disconnectIncomingHostSession(props.session.sessionId);
    } finally {
      pending.set(false);
    }
  }
  return (
    <View style={{ flexDirection: "row", minWidth: 0, alignItems: "center", gap: space.sm }}>
      <Icon name="monitor" size={14} color={palette().accent} />
      <Text style={{
        ...textStyle("caption", { color: palette().text }), fontWeight: uiFontWeight("600"),
        minWidth: 0, flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis",
      }}>{name()}</Text>
      <Badge label={access()} size="xs" />
      <Button
        testID={`remote-desktop-end-${props.session.sessionId}`}
        label={tr("remoteDesktop.disconnect")}
        accessibilityLabel={tr("remoteDesktop.disconnectController", { controller: name() })}
        variant="danger" size="sm" loading={pending()} disabled={pending()}
        onPress={() => void disconnect()}
      />
    </View>
  );
}

/** Keep a single session one click away. Expand concurrent sessions by id,
 * so a newly attached viewer can never change which session a row ends. */
export function RemoteDesktopHostBanner(): JSX.Element {
  const expanded = signal(false);
  const multiple = () => remoteDesktopHostSessions().length > 1;
  const width = () => Math.min(layout.inspectorMinWidth, windowSize().width - 2 * space.md);
  effect(() => { if (!multiple()) expanded.set(false); });
  return (
    <If when={remoteDesktopHostSessions().length > 0}>
      <View
        accessibilityLabel="remote-desktop-host-banner"
        style={{
          position: "absolute",
          top: layout.topBarHeight + space.sm,
          right: space.md,
          zIndex: 80,
          maxWidth: width(),
          gap: space.xs,
          paddingVertical: space.xs,
          paddingHorizontal: space.sm,
          borderRadius: expanded() ? radii.lg : radii.pill,
          backgroundColor: palette().surfaceElevated,
          borderWidth: 1,
          borderColor: palette().border,
          boxShadow: elevationShadow(2),
        }}
      >
        <If when={multiple()} else={
          <If when={remoteDesktopHostSessions()[0]}>{session => <IncomingSessionRow session={session()} />}</If>
        }>
          <Button testID="remote-desktop-incoming-list" size="sm" variant="ghost" leadingIcon="monitor"
            label={tr("remoteDesktop.incomingCount", { count: formatCount(remoteDesktopHostSessions().length) })}
            trailingIcon={expanded() ? "chevron-up" : "chevron-down"}
            expanded={expanded()} onPress={() => expanded.update(value => !value)} />
          <If when={expanded()}>
            <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel scrollbar
              style={{ width: width() - 2 * space.sm, maxHeight: windowSize().height / 2, minHeight: 0 }}
              contentStyle={{ gap: space.xs }}>
              <Each of={remoteDesktopHostSessions()} key={s => s.sessionId}>
                {session => <IncomingSessionRow session={session()} />}
              </Each>
            </Scroll>
          </If>
        </If>
      </View>
    </If>
  );
}

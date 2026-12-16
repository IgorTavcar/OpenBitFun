import { ToolPaneHeader } from "../ui/toolPane";
import { cleanup, Clipboard, computed, effect, fontScale, keymap, pixelRatio, platform, Scroll, signal, Text, untracked, View, type Point, type ViewRef } from "nsh";
import { Terminal, type TerminalRef } from "nsh/base";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { OverflowText } from "../../../../design-system/packages/nsh-ui/src/content";
import { DocumentTabTrigger, onMiddleClick } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { fleetDeviceById } from "../fleetStore";
import { formatCount } from "../format";
import { localizeHostError, tr } from "../i18n";
import { terminalFocused } from "../shortcutsStore";
import {
  toolDeviceId as deviceContext,
  toolWorkspace as activeWorkspace,
  toolWorkspaceId as activeWorkspaceId,
  toolWorkspaceRoot as activeWorkspaceRoot,
} from "../auxScope";
import { settingsValues } from "../settingsStore";
import { isRemoteWorkspace } from "../shared/workspaceUtils";
import {
  activeTerminalTab,
  applyTerminalTitle,
  attachTerminalWriter,
  chooseShell,
  clearTerminalView,
  closeTerminalTab,
  ensureTerminal,
  findConfiguredTerminalShell,
  getTerminalScrollback,
  renameTerminalTab,
  renamingTerminal,
  visibleTerminalTabs,
  loadTerminalPreferences,
  loadTerminalShells,
  openProfile,
  openTerminal,
  selectedShellId,
  selectTerminal,
  sendTerminalInput,
  registerTerminalViewport,
  shellChoices,
  shellTypeOf,
  terminalId,
  terminalMessage,
  terminalPreferences,
  terminalStatus,
} from "../terminalStore";
import {
  closeProfileDraft,
  deleteProfile,
  loadTerminalProfiles,
  openProfileDraft,
  profileDraft,
  profileNotice,
  profileNoticeKind,
  profilesFor,
  saveProfileDraft,
  updateProfileDraft,
} from "../terminalProfiles";
import {
  compactLayout,
  componentAppearance,
  concentricRadius,
  controlHeight,
  isLightAppearance,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  terminalFontFamily,
  textStyle,
  uiFontWeight,
} from "../theme";
import { deviceException, stateColor, StateMark, type MarkState } from "../ui/fleet";
import { Icon } from "../ui/icons";
import { createContextMenuTrigger, touchAwareHoverStyle, triggerTouchHaptic } from "../ui/touchInteraction";
import {
  MOTION_DURATION,
  paintTransition,
  pressTransition,
  Spinner,
  tactileActiveStyle,
  desktopWheelLineHeight,
} from "../ui/motion";
import {
  FloatingNotice,
  ContextMenuOverlay,
  DropdownMenu,
  ModalDialog,
  pushToast,
  SelectDropdown,
  type DropdownMenuItem,
  type SelectDropdownOption,
} from "../ui/overlays";
import {
  Button,
  EmptyStateCard,
  focusRingStyle,
  IconButton,
  InputBox,
  TooltipBubble,
  type InlineBannerTone,
} from "../ui/primitives";
import { RemoteWorkspaceStatusBanner } from "../ui/RemoteWorkspaceStatusBanner";
import { createSceneWidth, DocumentTabSurface, documentTabStyle, toolBarStyle, WORKBENCH_TOUCH_MIN } from "../ui/workbenchLayout";
import { ToolbarSeparator } from "../ui/Toolbar";
import { createTerminalColorOutput, encodeTerminalPaste } from "../ui/terminalColors";

/**
 * Mounted `<Terminal>` widget refs across full-screen and compact AuxPane
 * instances. Fan-out writing + replay-on-mount prevents a remounted or AuxPane
 * terminal from appearing blank when a shell session is already active.
 */
const mountedTerminals = new Set<{ write(data: string): void; reset(): void }>();

function writeToMountedTerminals(data: string): void {
  for (const ref of mountedTerminals) {
    ref.write(data);
  }
}

function resetMountedTerminals(): void {
  for (const ref of mountedTerminals) {
    ref.reset();
  }
}

const profileModalOpen = signal(false);

function terminalMarkState(status: string): MarkState {
  const lower = status.toLowerCase();
  if (lower === "starting") return "queued";
  if (lower === "failed") return "failed";
  if (lower.startsWith("exited") || lower === "closed") return "stopped";
  return "idle";
}

function localizedTabStatus(status: string): string {
  const trimmed = status.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "running") return "";
  if (lower === "starting") return tr("terminal.statusStarting");
  if (lower === "exited") return tr("terminal.statusExited");
  const exitedMatch = /^exited\s*\((-?\d+)\)$/i.exec(trimmed);
  if (exitedMatch) return tr("terminal.statusExitedCode", { code: exitedMatch[1] });
  if (lower === "failed") return tr("terminal.statusFailed");
  if (lower === "closed") return tr("terminal.statusClosed");
  return status;
}

function profileNoticeTone(): InlineBannerTone {
  // The tone travels with the notice: translated text is never sniffed.
  return profileNoticeKind();
}

function profileSpecLabel(profile: {
  shellType: string;
  shellId: string;
  startupCommand: string;
}): string {
  const shellLabel = profile.shellType || profile.shellId || tr("terminal.defaultShellName");
  return `${shellLabel}${profile.startupCommand ? ` · ${profile.startupCommand}` : ""}`;
}

/**
 * Terminal tab chip using sibling pressable tab label and sibling close
 * IconButton (avoiding nested interactive buttons).
 */
function TabChip(props: {
  tabId: string;
  index: number;
  title: string;
  status: string;
  active: boolean;
  maxWidth: number;
  compact?: boolean;
  agent?: boolean;
}) {
  const hovered = signal(false);
  const menuPosition = signal<Point | null>(null);
  const chipRef = signal<ViewRef | null>(null);
  const innerRadius = concentricRadius(radii.sm, space.hair);
  effect(() => {
    if (!props.active) return;
    const node = chipRef();
    if (!node) return;
    try {
      node.reveal({ horizontal: "nearest", animated: false });
    } catch {
      // Layout may not be measured yet on initial mount.
    }
  });
  const statusLabel = () => localizedTabStatus(props.status);
  const fallbackTitle = () => tr("pane.terminal.tab", { n: props.index + 1 });
  const displayTitle = () => props.title || fallbackTitle();

  const startRename = () => {
    renameDraft.set(displayTitle());
    renamingTerminal.set(props.tabId);
  };
  const tabMenuTrigger = createContextMenuTrigger(pos => menuPosition.set(pos));

  return (
    <View
      ref={el => chipRef.set(el)}
      onContextMenu={tabMenuTrigger.onContextMenu}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onMouseUp={onMiddleClick(() => {
        if (renamingTerminal() === props.tabId) renamingTerminal.set(null);
        void closeTerminalTab(props.tabId);
      })}
      style={{
        boxSizing: "border-box",
        ...documentTabStyle(props.active),
        maxWidth: props.maxWidth,
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={touchAwareHoverStyle({ backgroundColor: props.active ? palette().panelHover : palette().surfaceSubtle })}
    >
      <DocumentTabSurface active={props.active} testID="terminal-tab-surface" />
      <UiTheme.Provider value={componentAppearance()}><DocumentTabTrigger
        tooltip={
          !compactLayout() ? (
            <TooltipBubble text={statusLabel() ? `${displayTitle()} · ${statusLabel()}` : displayTitle()} />
          ) : undefined
        }
        selected={props.active}
        label={`terminal-tab-${displayTitle()}`}
        onLongPress={tabMenuTrigger.onLongPress}
        onPress={event => {
          if (event?.clickCount === 2) {
            startRename();
            return;
          }
          selectTerminal(props.tabId);
        }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: compactLayout() ? layout.touchTarget : undefined,
          minWidth: compactLayout() ? layout.touchTarget : 0,
          maxWidth: props.maxWidth,
          flexShrink: 1,
          gap: space.chip,
          paddingVertical: space.hair,
          paddingLeft: compactLayout() ? space.md : space.hair,
          paddingRight: space.hair,
          borderRadius: innerRadius,
          borderCurve: "continuous",
          cursor: "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        activeStyle={tactileActiveStyle(0.97)}
        focusVisibleStyle={focusRingStyle()}
      >
        <If
          when={renamingTerminal() === props.tabId}
          else={
            <OverflowText behavior="fade" overflowStyle="ellipsis-middle" title=""
              style={{ maxWidth: props.compact ? 112 : 168 }}
              textStyle={{
                userSelect: "none",
                color: props.active ? palette().text : palette().textSecondary,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 16 / 12),
                fontWeight: uiFontWeight(props.active ? "600" : "500"),
              }}
            >
              {displayTitle()}
            </OverflowText>
          }
        >
          <View style={{ width: props.compact ? 112 : 150, minWidth: 0, flexShrink: 1 }}>
            <InputBox
              size="sm"
              value={renameDraft()}
              placeholder={fallbackTitle()}
              accessibilityLabel="terminal-rename-input"
              autoFocus={true}
              onChange={value => renameDraft.set(value)}
              onSubmit={() => renameTerminalTab(props.tabId, renameDraft() || displayTitle())}
              onKeyPress={event => {
                if (event.key === "Escape") renamingTerminal.set(null);
              }}
            />
          </View>
        </If>
        <If when={props.agent}>
          <View
            tooltip={compactLayout() ? undefined : <TooltipBubble text={tr("terminal.agentCreatedHint")} />}
            style={{ flexShrink: 0 }}
          >
            <Text
              style={{
                userSelect: "none",
                color: palette().textMuted,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 14 / 11),
              }}
            >
              {tr("terminal.agentBadge")}
            </Text>
          </View>
        </If>
        <If when={statusLabel()}>
          <Text
            style={{
              userSelect: "none",
              color: stateColor(terminalMarkState(props.status)),
              fontSize: textSize(11),
              lineHeight: textLineHeight(11, 14 / 11),
              fontVariant: ["tabular-nums"],
              flexShrink: 0,
            }}
          >
            {statusLabel()}
          </Text>
        </If>
      </DocumentTabTrigger></UiTheme.Provider>
      <IconButton
        icon="close"
        size="xs"
        boxSize={compactLayout() ? layout.touchTarget : undefined}
        iconSize={12}
        tooltip={tr("terminal.closeShell")}
        accessibilityLabel={"\u00d7"}
        style={{
          borderRadius: innerRadius,
          opacity: compactLayout() || props.active || hovered() ? 0.86 : 0.34,
        }}
        onPress={() => void closeTerminalTab(props.tabId)}
      />
      <ContextMenuOverlay
        open={menuPosition() !== null}
        position={menuPosition()}
        items={[
          {
            id: "rename",
            label: tr("common.rename"),
            icon: "edit",
            accessibilityLabel: "terminal-rename-tab",
            onSelect: startRename,
          },
          {
            id: "clear",
            label: tr("terminal.clear"),
            icon: "trash",
            accessibilityLabel: "terminal-clear",
            onSelect: () => void clearTerminalView(props.tabId),
          },
        ]}
        onClose={() => menuPosition.set(null)}
      />
    </View>
  );
}

const renameDraft = signal("");

function shellOptions(): SelectDropdownOption<string>[] {
  const remote = isRemoteWorkspace(activeWorkspace());
  const saved = remote ? undefined : findConfiguredTerminalShell(terminalPreferences()?.defaultShell ?? "");
  const defaultName = remote ? tr("terminal.sshDefaultShell") : saved?.name || saved?.type;
  return [
    {
      value: "__default__",
      label: defaultName ? tr("terminal.shellLabel", { name: defaultName }) : tr("terminal.defaultShellLabel"),
      description: remote ? undefined : tr("terminal.hostDefaultShell"),
      icon: "terminal",
      accessibilityLabel: "shell-option-default",
    },
    ...(remote ? [] : shellChoices()).map(shell => ({
      value: shell.key,
      label: tr("terminal.shellLabel", { name: shell.name || shell.path || shell.type }),
      description: shell.path || shell.type,
      icon: "terminal" as const,
      accessibilityLabel: `shell-option-${shell.key}`,
    })),
  ];
}

function NewTerminalButton(props: { disabled: boolean; onCreate: (shellId?: string) => void }) {
  const open = signal(false);
  const anchor = signal<ViewRef | null>(null);
  const menuItems = (): DropdownMenuItem[] => [
    { id: "new", label: tr("pane.terminal.new"), onSelect: () => props.onCreate() },
    ...shellChoices().map((shell, index) => ({
      id: `shell-${shell.key}`,
      label: shell.name || shell.path || shell.type,
      separator: index === 0,
      onSelect: () => props.onCreate(shell.key),
    })),
  ];

  return (
    <View
      ref={el => anchor.set(el)}
      style={{ flexDirection: "row", alignItems: "center", borderRadius: radii.md, backgroundColor: palette().panelHover }}
    >
      <IconButton
        icon="plus"
        size="sm"
        iconSize={18}
        disabled={props.disabled}
        tooltip={tr("pane.terminal.new")}
        accessibilityLabel={tr("terminal.newShell")}
        onPress={() => props.onCreate()}
      />
      <IconButton
        icon="chevron-down"
        size="sm"
        iconSize={13}
        style={{ width: controlHeight.xs }}
        active={open()}
        disabled={props.disabled}
        tooltip={tr("terminal.newWithShell")}
        accessibilityLabel={tr("terminal.newWithShell")}
        onPress={() => open.set(!open())}
      />
      <DropdownMenu
        open={open() && !props.disabled}
        anchor={anchor()}
        align="end"
        items={menuItems()}
        onClose={() => open.set(false)}
      />
    </View>
  );
}

function quickProfileOptions(): SelectDropdownOption<string>[] {
  return profilesFor(activeWorkspaceRoot()).map(profile => ({
    value: profile.id,
    label: profile.name,
    description: profileSpecLabel(profile),
    icon: "terminal-square" as const,
    accessibilityLabel: `profile-quick-${profile.name}`,
  }));
}

export interface TerminalGrid {
  fontFamily: string;
  /** Unscaled base font size; NSH 0.9+ scales both cell metrics and row text by `fontScale()`. */
  fontSize: number;
  /** Unscaled base line height aligned so `lineHeight * fontScale()` lands on whole device pixels. */
  lineHeight: number;
  scrollback: number;
}

/**
 * Resolves `<Terminal>` grid metrics for the active display density and OS text scale.
 *
 * NSH 0.9+ scales `<Terminal>` cell width, row height, and row `<Text>` by `fontScale()`
 * directly, so we pass unscaled `fontSize` and `lineHeight` aligned to whole device pixels
 * after scaling.
 */
export function resolveTerminalGrid(options: {
  fontFamily?: string | null;
  fontSize: number;
  scrollback?: number;
  pixelRatio: number;
  fontScale: number;
}): TerminalGrid {
  const scale = Number.isFinite(options.pixelRatio) && options.pixelRatio > 0 ? options.pixelRatio : 1;
  const textScale = Number.isFinite(options.fontScale) && options.fontScale > 0 ? options.fontScale : 1;
  const baseLineHeight = Math.round(options.fontSize * (18 / 13));
  return {
    fontFamily: terminalFontFamily(options.fontFamily),
    fontSize: options.fontSize,
    // NSH lays out each rendered row on whole device pixels. Align the unscaled
    // base line height so `lineHeight * fontScale()` lands on whole device pixels
    // on fractional displays and non-100% OS text scales.
    lineHeight: Math.round(baseLineHeight * textScale * scale) / (textScale * scale),
    scrollback: options.scrollback ?? 10_000,
  };
}

interface TerminalViewportProps extends TerminalGrid {
  canPaste: () => boolean;
  onPasteAction?: (paste: (() => Promise<void>) | null, owner?: () => Promise<void>) => void;
}

function TerminalViewport(props: TerminalViewportProps) {
  const cursorStyle = () => {
    const accent = palette().accent;
    const common = { backgroundColor: accent, opacity: 0.72 };
    switch (terminalPreferences()?.cursor) {
      case "bar": return { ...common, width: space.hair };
      case "underline": return { opacity: common.opacity, borderBottomWidth: space.hair, borderBottomColor: accent };
      default: return { ...common, borderRadius: radii.xs };
    }
  };
  let mounted = true;
  let bound: TerminalRef | undefined;
  let wrapperRef: ViewRef | null = null;
  let attachFrame: number | undefined;
  let light = isLightAppearance();
  let bracketedPaste = false;
  let skipNextCloseFocus = false;
  const selectedText = signal("");
  const menuPosition = signal<Point | null>(null);
  const menuSelection = signal("");
  const viewportFocused = signal(false);
  const newProjection = () => createTerminalColorOutput(light ? "light" : "dark", {
    onBracketedPasteChange: enabled => {
      bracketedPaste = enabled;
    },
  });
  let projectOutput = newProjection();
  const viewport = registerTerminalViewport();
  terminalFocused.set(true);
  const renderer = {
    write(data: string) {
      const output = projectOutput(data);
      if (output) bound?.write(output);
    },
    reset() {
      bracketedPaste = false;
      projectOutput = newProjection();
      bound?.reset();
    },
  };
  const appleKeys = () => platform.os === "macos" || platform.os === "ios" || keymap.label("mod+v").includes("⌘");
  const copyShortcut = () => keymap.label(appleKeys() ? "mod+c" : "ctrl+shift+c");
  const pasteShortcut = () => keymap.label(appleKeys() ? "mod+v" : "ctrl+shift+v");

  async function copyTerminalSelection(text = selectedText()): Promise<void> {
    if (!text) return;
    try {
      if (await Clipboard.writeText(text) === "failed") {
        if (mounted) pushToast(tr("common.copyFailed"), "error");
      }
    } catch {
      if (mounted) pushToast(tr("common.copyFailed"), "error");
    }
  }

  async function pasteIntoTerminal(): Promise<void> {
    if (!mounted || !props.canPaste()) return;
    const targetId = terminalId();
    const targetDevice = deviceContext();
    try {
      const text = await Clipboard.readText();
      if (!mounted || !props.canPaste() || terminalId() !== targetId || deviceContext() !== targetDevice) return;
      const encoded = encodeTerminalPaste(text, bracketedPaste);
      if (encoded) {
        viewport.input();
        sendTerminalInput(encoded);
        bound?.focus();
        return;
      }
    } catch {
      // Browsers can refuse a clipboard read outside a system paste gesture.
    }
    if (mounted) pushToast(tr("sessions.pasteUnavailable", { shortcut: pasteShortcut() }), "warning");
    bound?.focus();
  }

  props.onPasteAction?.(pasteIntoTerminal);

  const terminalMenuItems = (): DropdownMenuItem[] => {
    const selection = menuSelection();
    return [
      {
        id: "copy",
        label: tr("common.copy"),
        icon: "copy",
        shortcut: copyShortcut(),
        disabled: !selection,
        accessibilityLabel: "terminal-context-copy",
        onSelect: () => void copyTerminalSelection(selection),
      },
      {
        id: "paste",
        label: tr("common.paste"),
        icon: "clipboard-paste",
        shortcut: pasteShortcut(),
        disabled: !props.canPaste(),
        accessibilityLabel: "terminal-context-paste",
        onSelect: () => void pasteIntoTerminal(),
      },
      {
        id: "select-all",
        label: tr("shell.menu.selectAll"),
        icon: "scan-text",
        shortcut: appleKeys() ? keymap.label("mod+a") : undefined,
        accessibilityLabel: "terminal-context-select-all",
        onSelect: () => {
          skipNextCloseFocus = true;
          wrapperRef?.selectAll();
        },
      },
      {
        id: "clear",
        label: tr("terminal.clear"),
        icon: "trash",
        separator: true,
        disabled: !terminalId(),
        accessibilityLabel: "terminal-context-clear",
        onSelect: () => {
          const id = terminalId();
          if (id) void clearTerminalView(id);
        },
      },
    ];
  };

  function replayScrollback() {
    const active = visibleTerminalTabs().find(tab => tab.id === terminalId());
    if (active) renderer.write(getTerminalScrollback(active.id, active.deviceId));
  }
  effect(() => {
    terminalId();
    deviceContext();
    selectedText.set("");
    menuSelection.set("");
    menuPosition.set(null);
  });
  effect(() => {
    if (!viewportFocused() || appleKeys() || menuPosition() !== null) return;
    return keymap.bind({
      "ctrl+shift+v": () => void pasteIntoTerminal(),
      "ctrl+shift+c": () => {
        if (selectedText()) void copyTerminalSelection();
      },
    }, { when: "always", forFocus: true });
  });
  effect(() => {
    const nextLight = isLightAppearance();
    if (nextLight === light) return;
    light = nextLight;
    // Recolor existing history from the original bytes without restarting the shell.
    if (mountedTerminals.has(renderer)) untracked(() => {
      renderer.reset();
      replayScrollback();
    });
  });
  cleanup(() => {
    mounted = false;
    props.onPasteAction?.(null, pasteIntoTerminal);
    if (attachFrame !== undefined) cancelAnimationFrame(attachFrame);
    viewport.dispose();
    mountedTerminals.delete(renderer);
    terminalFocused.set(mountedTerminals.size > 0);
  });

  const viewportMenuTrigger = createContextMenuTrigger(pos => {
    menuSelection.set(selectedText());
    menuPosition.set(pos);
  });

  return (
    <>
      {/* Outer selectable view intercepts right-clicks from Terminal's inner selectable
          list so the terminal menu includes Paste and Clear alongside Copy / Select All. */}
      <View
        ref={node => { wrapperRef = node; }}
        selectable
        onSelectionChange={event => selectedText.set(event.text)}
        onContextMenu={viewportMenuTrigger.onContextMenu}
        onLongPress={viewportMenuTrigger.onLongPress}
        style={{ flex: 1, minHeight: 0, minWidth: 0 }}
        onFocusIn={() => {
          viewportFocused.set(true);
          viewport.focus();
        }}
        onFocusOut={() => viewportFocused.set(false)}
      >
        <Terminal
          ref={ref => {
            if (!ref || bound === ref) return;
            if (attachFrame !== undefined) cancelAnimationFrame(attachFrame);
            mountedTerminals.delete(renderer);
            bound = ref;
            // Refs can arrive before the native component has been mounted. Replay
            // the current buffer once the renderer exists, then receive live output.
            attachFrame = requestAnimationFrame(() => {
              attachFrame = undefined;
              bracketedPaste = false;
              projectOutput = newProjection();
              replayScrollback();
              mountedTerminals.add(renderer);
            });
          }}
          style={{ flex: 1, minHeight: 0, minWidth: 0 }}
          fontFamily={props.fontFamily}
          fontSize={props.fontSize}
          lineHeight={props.lineHeight}
          cursorStyle={cursorStyle()}
          accessibilityLabel="terminal-viewport"
          scrollback={props.scrollback}
          onData={event => {
            viewport.input();
            sendTerminalInput(event.data);
          }}
          onResize={event => viewport.resize(event.cols, event.rows)}
          onTitleChange={event => {
            const id = terminalId();
            if (id) applyTerminalTitle(id, event.title);
          }}
        />
      </View>
      <ContextMenuOverlay
        open={menuPosition() !== null}
        position={menuPosition()}
        items={menuPosition() ? terminalMenuItems() : []}
        onClose={() => {
          menuPosition.set(null);
          if (skipNextCloseFocus) skipNextCloseFocus = false;
          else bound?.focus();
        }}
      />
    </>
  );
}

export function TerminalScene(props: { compact?: boolean } = {}) {
  attachTerminalWriter(writeToMountedTerminals, resetMountedTerminals);
  const grid = computed<TerminalGrid>(() => {
    const prefs = terminalPreferences();
    return resolveTerminalGrid({
      fontFamily: prefs?.fontFamily,
      fontSize: prefs?.fontSize ?? textSize(13),
      scrollback: prefs?.scrollback,
      pixelRatio: pixelRatio(),
      fontScale: fontScale(),
    });
  });
  const sceneWidth = createSceneWidth();
  const tabStrip = createSceneWidth();
  const compactMenuOpen = signal(false);
  const compactMenuAnchor = signal<ViewRef | null>(null);
  const runProfileOpen = signal(false);
  const runProfileAnchor = signal<ViewRef | null>(null);
  let activeViewportPaste: (() => Promise<void>) | null = null;

  const scopeDevice = () => fleetDeviceById(deviceContext());
  const deviceOffline = () => deviceException(scopeDevice()?.state) === "offline";
  const deviceLabel = () => scopeDevice()?.name || tr("device.thisDevice");

  // The host resolves a terminal through its workspace, and the workspace list
  // arrives after this scene mounts: create the shell when the workspace is known
  // rather than once with nothing to attach it to.
  const savedTerminalSettings = () => Object.entries(settingsValues()).filter(([path]) => path.startsWith("terminal."));
  let previousSettingKey = "";
  effect(() => {
    const key = JSON.stringify([deviceContext(), savedTerminalSettings()]);
    if (key === previousSettingKey) return;
    const force = previousSettingKey !== "";
    previousSettingKey = key;
    void loadTerminalPreferences(force);
  });
  effect(() => {
    deviceContext();
    if (!isRemoteWorkspace(activeWorkspace())) void loadTerminalShells();
  });
  void loadTerminalProfiles();
  effect(() => {
    const workspaceId = activeWorkspaceId();
    if (!workspaceId || deviceOffline()) return;
    void ensureTerminal(workspaceId);
  });
  effect(() => {
    const next = profileDraft() !== null;
    if (profileModalOpen() !== next) profileModalOpen.set(next);
  });

  const startNewShell = (shellId?: string) => {
    if (deviceOffline()) return;
    void openTerminal(activeWorkspaceId(), { shellId });
  };
  const toggleProfileModal = () =>
    profileDraft()
      ? closeProfileDraft()
      : openProfileDraft(selectedShellHere() ?? "", shellTypeOf(selectedShellHere()));
  const openQuickProfile = (id: string) => {
    const match = profilesFor(activeWorkspaceRoot()).find(p => p.id === id);
    if (match) void openProfile(activeWorkspaceId(), match);
  };
  const activeExited = () => {
    const active = activeTerminalTab();
    if (!active) return false;
    return active.status.toLowerCase().startsWith("exited");
  };
  const canPasteTerminal = () => Boolean(terminalId()) && !deviceOffline() && !activeExited();
  const activeExitedText = () => {
    const active = activeTerminalTab();
    if (!active) return "";
    if (typeof active.exitCode === "number") {
      return tr("pane.terminal.exited", { code: active.exitCode });
    }
    const parsed = /^exited\s*\((-?\d+)\)$/i.exec(active.status.trim());
    if (parsed) return tr("pane.terminal.exited", { code: parsed[1] });
    return tr("terminal.statusExited");
  };

  const selectedShellHere = () => {
    const id = selectedShellId();
    return !isRemoteWorkspace(activeWorkspace()) && shellChoices().some(shell => shell.key === id) ? id : null;
  };
  const compactMenuItems = (): DropdownMenuItem[] => {
    const currentShell = selectedShellHere();
    const profiles = profilesFor(activeWorkspaceRoot());
    const items: DropdownMenuItem[] = [];
    if (terminalId()) {
      items.push(
        {
          id: "paste",
          label: tr("common.paste"),
          icon: "clipboard-paste",
          disabled: !canPasteTerminal(),
          accessibilityLabel: "terminal-compact-paste",
          onSelect: () => void activeViewportPaste?.(),
        },
        { id: "sep-shells", label: "", separator: true },
      );
    }
    items.push(...shellOptions().map(option => ({
      id: `shell-${option.value}`,
      label: option.label,
      hint: option.description,
      icon: ((currentShell ?? "__default__") === option.value ? "check" : "terminal") as "check" | "terminal",
      accessibilityLabel: option.accessibilityLabel,
      disabled: isRemoteWorkspace(activeWorkspace()),
      onSelect: () => chooseShell(option.value === "__default__" ? null : option.value),
    })));

    if (profiles.length > 0) {
      items.push({ id: "sep-profiles-quick", label: "", separator: true });
      for (const profile of profiles) {
        items.push({
          id: `quick-profile-${profile.id}`,
          label: tr("terminal.openProfile", { name: profile.name }),
          icon: "play",
          accessibilityLabel: `profile-quick-${profile.name}`,
          onSelect: () => void openProfile(activeWorkspaceId(), profile),
        });
      }
    }

    items.push({ id: "sep-manage", label: "", separator: true });
    items.push({
      id: "manage-profiles",
      label: tr("terminal.profilesCount", { count: formatCount(profiles.length) }),
      icon: "sliders",
      accessibilityLabel: "profiles-toggle",
      onSelect: toggleProfileModal,
    });
    return items;
  };

  const runProfileItems = (): DropdownMenuItem[] =>
    quickProfileOptions().map(option => ({
      id: `run-profile-${option.value}`,
      label: option.label,
      hint: option.description,
      icon: "play",
      accessibilityLabel: option.accessibilityLabel,
      onSelect: () => openQuickProfile(option.value),
    }));

  // Width-driven: wide panes (>= 680 pt, including bottom-docked AuxPane) show the full toolbar;
  // narrow panes (< 680 pt or phone) collapse extras into the compact `+` / `⋯` menu.
  const narrow = () =>
    compactLayout() ||
    sceneWidth.stacked() ||
    (sceneWidth.width() > 0 && sceneWidth.width() < 680);

  // Share the space the toolbar actually leaves. With many shells, keep
  // each title readable and let the strip scroll to the selected tab.
  const tabMaxWidth = computed(() => {
    const cap = narrow() ? 176 : 240;
    const count = visibleTerminalTabs().length;
    if (!count || !tabStrip.width()) return cap;
    const share = (tabStrip.width() - (count - 1) * space.hair) / count;
    return Math.min(cap, Math.max(128, Math.floor(share)));
  });

  return (
    <View
      onLayout={sceneWidth.onLayout}
      style={{
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        flexDirection: "column",
        backgroundColor: palette().canvas,
      }}
    >
      <If when={!props.compact}>
        <ToolPaneHeader />
      </If>
      <RemoteWorkspaceStatusBanner compact={props.compact} />
      {/* Full workbench toolbar: tabs, profile controls, and the new terminal split button. */}
      <If when={!narrow()}>
        <View style={{ ...toolBarStyle(), flexWrap: "wrap" }}>
          <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal scrollbar={false} onLayout={tabStrip.onLayout} style={{ flex: 1, minWidth: 140, overflow: "hidden" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair }}>
              <Each of={visibleTerminalTabs()} key={tab => tab.id}>
                {(tab, index) => (
                  <TabChip
                    tabId={tab().id}
                    index={index()}
                    title={tab().title}
                    status={tab().status}
                    active={tab().id === terminalId()}
                    maxWidth={tabMaxWidth()}
                    compact={tabMaxWidth() < 176}
                    agent={Boolean(tab().agentCreated)}
                  />
                )}
              </Each>
              <If when={visibleTerminalTabs().length === 0}>
                <Text
                  style={{
                    ...textStyle("caption"),
                    paddingHorizontal: space.xs,
                  }}
                >
                  {terminalStatus() === "starting"
                    ? tr("terminal.startingShell")
                    : tr("terminal.noActiveShell")}
                </Text>
              </If>
            </View>
          </Scroll>

          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
            <If when={profilesFor(activeWorkspaceRoot()).length > 0}>
              <View ref={el => runProfileAnchor.set(el)} style={{ flexShrink: 0 }}>
                <IconButton
                  icon="play"
                  size="sm"
                  active={runProfileOpen()}
                  tooltip={tr("terminal.runProfile")}
                  accessibilityLabel="profiles-picker"
                  onPress={() => runProfileOpen.set(!runProfileOpen())}
                />
              </View>
              <DropdownMenu
                open={runProfileOpen()}
                anchor={runProfileAnchor()}
                align="end"
                items={runProfileItems()}
                onClose={() => runProfileOpen.set(false)}
              />
            </If>
            <Button
              label={tr("terminal.profilesCount", {
                count: formatCount(profilesFor(activeWorkspaceRoot()).length),
              })}
              variant="ghost"
              size="sm"
              accessibilityLabel="profiles-toggle"
              onPress={toggleProfileModal}
            />
            <ToolbarSeparator />
            <NewTerminalButton disabled={deviceOffline()} onCreate={startNewShell} />
          </View>
        </View>
      </If>

      {/* Narrow strip (< 680 pt or phone): tabs, a quiet '+', and one "…" menu. */}
      <If when={narrow()}>
        <View style={toolBarStyle()}>
          <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal scrollbar={false} onLayout={tabStrip.onLayout} style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair }}>
              <Each of={visibleTerminalTabs()} key={tab => tab.id}>
                {(tab, index) => (
                  <TabChip
                    tabId={tab().id}
                    index={index()}
                    title={tab().title}
                    status={tab().status}
                    active={tab().id === terminalId()}
                    maxWidth={tabMaxWidth()}
                    agent={Boolean(tab().agentCreated)}
                    compact={true}
                  />
                )}
              </Each>
              <If when={visibleTerminalTabs().length === 0}>
                <Text
                  style={{
                    ...textStyle("caption"),
                    paddingHorizontal: space.xs,
                  }}
                >
                  {terminalStatus() === "starting"
                    ? tr("terminal.startingShell")
                    : tr("terminal.noActiveShell")}
                </Text>
              </If>
            </View>
          </Scroll>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair, flexShrink: 0 }}>
            <IconButton
              icon="plus"
              size={compactLayout() ? "md" : "sm"}
              disabled={deviceOffline()}
              tooltip={tr("pane.terminal.new")}
              accessibilityLabel={tr("terminal.newShell")}
              onPress={startNewShell}
            />
            <View ref={el => compactMenuAnchor.set(el)} style={{ flexShrink: 0 }}>
              <IconButton
                icon="more"
                size={compactLayout() ? "md" : "sm"}
                active={compactMenuOpen() || Boolean(profileDraft())}
                tooltip={tr("terminal.shellOptions")}
                accessibilityLabel="terminal-compact-menu"
                onPress={() => compactMenuOpen.set(!compactMenuOpen())}
              />
            </View>
          </View>
          <DropdownMenu
            open={compactMenuOpen()}
            anchor={compactMenuAnchor()}
            align="end"
            items={compactMenuItems()}
            onClose={() => compactMenuOpen.set(false)}
          />
        </View>
      </If>

      <ModalDialog
        open={profileModalOpen()}
        title={tr("terminal.profilesTitle")}
        subtitle={tr("terminal.profilesSubtitle", {
          workspace: activeWorkspaceRoot() || tr("terminal.thisWorkspace"),
        })}
        size="md"
        accessibilityLabel="terminal-profiles-modal"
        onClose={() => closeProfileDraft()}
        footer={
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            <Button
              label={tr("common.cancel")}
              variant="secondary"
              size="sm"
              accessibilityLabel="profile-cancel"
              onPress={() => closeProfileDraft()}
            />
            <Button
              label={tr("terminal.saveProfile")}
              variant="primary"
              size="sm"
              accessibilityLabel="profile-save"
              onPress={() => void saveProfileDraft()}
            />
          </View>
        }
      >
        <If when={Boolean(profileDraft())}>
          <View style={{ gap: space.lg }}>
            <If when={profilesFor(activeWorkspaceRoot()).length === 0}>
              <Text style={textStyle("label", { color: palette().textSecondary })}>
                {tr("terminal.noProfilesYet")}
              </Text>
            </If>
            <If when={profilesFor(activeWorkspaceRoot()).length > 0}>
              <View
                style={{
                  borderRadius: radii.lg,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().panelRaised,
                  overflow: "hidden",
                }}
              >
                <Each of={profilesFor(activeWorkspaceRoot())} key={profile => profile.id}>
                  {(profile, index) => (
                    <View
                      style={{
                        position: "relative",
                        flexDirection: "column",
                        gap: space.xs,
                        minHeight: layout.touchTarget,
                        justifyContent: "center",
                        paddingHorizontal: space.lg,
                        paddingVertical: space.sm,
                      }}
                    >
                      <If when={index() > 0}>
                        <View
                          style={{
                            position: "absolute",
                            top: 0,
                            left: space.lg,
                            right: 0,
                            height: 1,
                            backgroundColor: palette().borderSubtle,
                          }}
                        />
                      </If>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          minWidth: 0,
                        }}
                      >
                        <Button
                          label={tr("terminal.openProfile", { name: profile().name })}
                          variant="ghost"
                          size="xs"
                          leadingIcon="play"
                          accessibilityLabel={`profile-open-${profile().name}`}
                          style={{ flexShrink: 1, minWidth: 0 }}
                          onPress={() => {
                            closeProfileDraft();
                            void openProfile(activeWorkspaceId(), profile());
                          }}
                        />
                        <View style={{ flex: 1 }} />
                        <Button
                          label={tr("common.delete")}
                          variant="ghost"
                          size="xs"
                          accessibilityLabel={`profile-delete-${profile().name}`}
                          onPress={() => void deleteProfile(profile().id)}
                        />
                      </View>
                      <View
                        tooltip={compactLayout() ? undefined : <TooltipBubble text={profileSpecLabel(profile())} />}
                        style={{ minWidth: 0 }}
                      >
                        <Text
                          style={{
                            ...textStyle("mono", { color: palette().textSecondary }),
                            paddingLeft: space.hair,
                            numberOfLines: 1,
                            textOverflow: "ellipsis",
                          }}
                        >
                          {profileSpecLabel(profile())}
                        </Text>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            <View
              style={{
                gap: space.md,
                paddingTop: space.lg,
                borderTopWidth: 1,
                borderColor: palette().borderSubtle,
              }}
            >
              <Text
                style={{
                  ...textStyle("label", { color: palette().textSecondary }),
                  fontWeight: uiFontWeight("600"),
                }}
              >
                {tr("terminal.createProfile")}
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "flex-start",
                  gap: space.md,
                }}
              >
                <InputBox
                  label={tr("terminal.profileName")}
                  value={profileDraft()?.name ?? ""}
                  placeholder={tr("common.name")}
                  autoFocus={true}
                  accessibilityLabel="profile-name"
                  onChange={value => updateProfileDraft({ name: value })}
                  style={{ flex: 1, minWidth: 160 }}
                />
                <InputBox
                  label={tr("terminal.startupCommand")}
                  value={profileDraft()?.startupCommand ?? ""}
                  placeholder={tr("terminal.startupCommand")}
                  monospace={true}
                  accessibilityLabel="profile-command"
                  onChange={value => updateProfileDraft({ startupCommand: value })}
                  onSubmit={() => void saveProfileDraft()}
                  style={{ flex: 1.4, minWidth: 200 }}
                />
              </View>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  flexWrap: "wrap",
                }}
              >
                <Icon name="terminal" size={14} color={palette().textMuted} />
                <Text
                  style={{
                    ...textStyle("caption", { color: palette().textSecondary }),
                    fontWeight: uiFontWeight("500"),
                  }}
                >
                  {tr("terminal.profileShell")}
                </Text>
                <View style={{ flex: 1 }} />
                <SelectDropdown
                  options={shellOptions()}
                  value={profileDraft()?.shellId || "__default__"}
                  placeholder={tr("terminal.defaultShellLabel")}
                  accessibilityLabel="profile-shell-picker"
                  size="md"
                  minWidth={200}
                  maxWidth={260}
                  onChange={val => {
                    const nextId = val === "__default__" ? null : val;
                    updateProfileDraft({
                      shellId: nextId ?? "",
                      shellType: shellTypeOf(nextId),
                    });
                  }}
                />
              </View>
              <If when={profileNotice()}>
                {notice => (
                  <FloatingNotice
                    tone={profileNoticeTone()}
                    message={localizeHostError(notice())}
                  />
                )}
              </If>
            </View>
          </View>
        </If>
      </ModalDialog>

      <If when={terminalMessage()}>
        {message => (
          <FloatingNotice
            tone="danger"
            message={localizeHostError(message())}
            actionLabel={
              terminalStatus().toLowerCase() === "failed" || terminalStatus().toLowerCase() === "closed"
                ? tr("pane.terminal.restart")
                : undefined
            }
            onAction={
              terminalStatus().toLowerCase() === "failed" || terminalStatus().toLowerCase() === "closed"
                ? startNewShell
                : undefined
            }
            onDismiss={() => terminalMessage.set("")}
          />
        )}
      </If>

      {/* The widget draws its cells in the theme's text colour and paints no
          background of its own, so the surface behind it must follow the scheme:
          a fixed dark panel makes every glyph invisible in the light theme. */}
      <View
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          position: "relative",
          backgroundColor: palette().canvas,
          padding: space.sm,
        }}
      >
        {/* NSH measures columns and rows on layout and takes its scrollback
            limit at mount. Remeasure even when the pane's bounds stay fixed. */}
        <Each of={[grid()]} key={metrics => JSON.stringify(metrics)}>
          {metrics => (
            <TerminalViewport
              {...metrics()}
              canPaste={canPasteTerminal}
              onPasteAction={(paste, owner) => {
                if (paste) activeViewportPaste = paste;
                else if (!owner || activeViewportPaste === owner) activeViewportPaste = null;
              }}
            />
          )}
        </Each>
        <If when={visibleTerminalTabs().length === 0}>
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: palette().canvas,
              alignItems: "center",
              justifyContent: "center",
              padding: props.compact ? space.lg : space.x3l,
            }}
          >
            <If when={terminalStatus() === "starting"}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Spinner size={16} color={palette().accent} />
                <Text style={textStyle("label", { color: palette().textSecondary })}>
                  {tr("terminal.startingShell")}
                </Text>
              </View>
            </If>
            <If when={terminalStatus() !== "starting"}>
              <EmptyStateCard
                icon="terminal"
                title={tr("terminal.noActiveShell")}
                subtitle={tr("terminal.noActiveShellSubtitle")}
                actionLabel={!deviceOffline() && activeWorkspaceId() ? tr("pane.terminal.new") : undefined}
                onAction={!deviceOffline() && activeWorkspaceId() ? startNewShell : undefined}
              />
            </If>
          </View>
        </If>
      </View>

      {/* Touch accessory key bar for control and navigation keys missing on phone keyboards. */}
      <If when={compactLayout() && visibleTerminalTabs().length > 0 && !deviceOffline() && !activeExited()}>
        <View
          testID="terminal-mobile-keys"
          style={{
            flexShrink: 0,
            borderTopWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvasSubtle,
            paddingHorizontal: space.sm,
            display: "grid",
            // Keep the five control keys together and the cursor keys beside Paste.
            gridTemplateColumns: sceneWidth.width() >= WORKBENCH_TOUCH_MIN * 10 + space.sm * 2
              ? "repeat(10, minmax(0, 1fr))"
              : "repeat(5, minmax(0, 1fr))",
          }}
        >
          <Each
            of={[
              { id: "esc", label: "Esc", data: "\x1b" },
              { id: "tab", label: "Tab", data: "\t" },
              { id: "ctrl-c", label: "^C", data: "\x03" },
              { id: "ctrl-d", label: "^D", data: "\x04" },
              { id: "ctrl-l", label: "^L", data: "\x0c" },
              { id: "left", label: "←", data: "\x1b[D" },
              { id: "up", label: "↑", data: "\x1b[A" },
              { id: "down", label: "↓", data: "\x1b[B" },
              { id: "right", label: "→", data: "\x1b[C" },
              { id: "paste", label: tr("common.paste"), data: null },
            ]}
            key={item => item.id}
          >
            {item => (
              <View
                role="button"
                testID={`terminal-key-${item().id}`}
                accessibilityLabel={item().label}
                onPress={() => {
                  triggerTouchHaptic("light");
                  const data = item().data;
                  if (data === null) void activeViewportPaste?.();
                  else sendTerminalInput(data);
                }}
                activeStyle={tactileActiveStyle(0.95, { backgroundColor: palette().panelHover })}
                style={{
                  minWidth: 0, minHeight: WORKBENCH_TOUCH_MIN, paddingHorizontal: space.hair,
                  justifyContent: "center", cursor: "pointer", userSelect: "none",
                }}
              >
                <View style={{
                  minHeight: controlHeight.sm, borderRadius: radii.sm, borderCurve: "continuous",
                  backgroundColor: palette().panelRaised, alignItems: "center", justifyContent: "center",
                }}>
                  <Text style={{
                    ...textStyle(item().id === "paste" ? "caption" : "mono", { color: palette().text }),
                    fontWeight: uiFontWeight("500"), numberOfLines: 1, textOverflow: "ellipsis", maxWidth: "100%",
                  }}>{item().label}</Text>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Visual spec §4.10: 32px bottom offline or run-ended bar. */}
      <If when={deviceOffline()}>
        <View
          accessibilityLabel="terminal-offline-bar"
          style={{
            minHeight: controlHeight.md,
            paddingHorizontal: props.compact ? space.md : space.lg,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            flexShrink: 0,
            borderTopWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvasSubtle,
          }}
        >
          <Icon name="info" size={14} color={palette().textMuted} />
          <Text style={{ ...textStyle("caption"), flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
            {tr("pane.terminal.offline", { device: deviceLabel() })}
          </Text>
        </View>
      </If>
      <If when={!deviceOffline() && activeExited()}>
        <View
          accessibilityLabel="terminal-exited-bar"
          style={{
            minHeight: controlHeight.md,
            paddingHorizontal: props.compact ? space.md : space.lg,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            flexShrink: 0,
            borderTopWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvasSubtle,
          }}
        >
          <StateMark state="stopped" size={12} />
          <Text
            style={{
              ...textStyle("caption", { color: palette().textSecondary, tabular: true }),
              flex: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {activeExitedText()}
          </Text>
          <Button
            label={tr("pane.terminal.restart")}
            variant="ghost"
            size="xs"
            accessibilityLabel="terminal-restart"
            onPress={startNewShell}
          />
        </View>
      </If>
    </View>
  );
}

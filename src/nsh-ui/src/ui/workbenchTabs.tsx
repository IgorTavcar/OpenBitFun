import { computed, effect, Scroll, signal, untracked, View, type Point, type ScrollRef, type Size } from "nsh";
import { sizeToken, UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { DocumentTabs } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { LIBRARY_TAB_ICONS } from "../sidebarNavigation";
import { fleetActive } from "../bridge";
import { fleetNavigator, fleetSessionRow } from "../fleetStore";
import { accountStatus } from "../homeStore";
import { tr, type MessageKey } from "../i18n";
import {
  activeScene, activeSession, activeSessionDevice, activeSessionId, activeWorkspaceId, closeSessionView,
  deviceContext, libraryTab, navigateScene, selectSession, sessionSummaryOnDevice, sessions, type SceneId,
} from "../state";
import { componentAppearance, palette, space } from "../theme";
import { workbenchTabs as tabs, type WorkbenchTarget } from "../workbenchTabStore";
import { Icon, type IconName } from "./icons";
import { motionReduced, desktopWheelLineHeight } from "./motion";
import { ContextMenuOverlay, type DropdownMenuItem } from "./overlays";
import { IconButton } from "./primitives";
import {
  computeClampedScrollX,
  computeRevealScrollX,
  computeWorkbenchTabMetrics,
  computeWorkbenchTabSpan,
} from "./workbenchTabLayout";

const sceneLabels: Partial<Record<SceneId, MessageKey>> = {
  overview: "nav.overview",
  "task-board": "nav.routines",
  openbitfun: "nav.superAgent",
  settings: "nav.settings",
  files: "tools.files",
  git: "tools.changes",
  terminal: "tools.terminal",
  browser: "tools.browser",
};

const sceneIcons: Partial<Record<SceneId, IconName>> = {
  overview: "home",
  "task-board": "calendar",
  openbitfun: "sparkles",
  settings: "settings",
  files: "folder",
  git: "git-branch",
  terminal: "terminal",
  browser: "globe",
  sessions: "message-circle",
  library: "package",
};

export const workbenchTabCount = computed(() => tabs().length);

function resolvedSessionTitle(sessionId: string, deviceId: string): string {
  const local = sessionSummaryOnDevice(sessionId, deviceId)?.sessionName?.trim();
  if (local) return local;
  const fleetTitle = fleetActive() ? fleetSessionRow(deviceId, sessionId)?.title?.trim() : "";
  return fleetTitle || "";
}

const currentTarget = computed((): WorkbenchTarget | null => {
  const scene = activeScene();
  if (scene === "sessions") {
    const sessionId = activeSessionId();
    if (!sessionId) return null;
    const deviceId = activeSessionDevice();
    const session = activeSession();
    const fleetRow = fleetActive() ? fleetSessionRow(deviceId, sessionId) : null;
    return {
      id: `workbench-session-${deviceId}/${sessionId}`,
      scene,
      sessionId,
      deviceId,
      workspaceId: session?.workspaceId || fleetRow?.workspaceId || activeWorkspaceId() || undefined,
      title: session?.sessionName?.trim() || fleetRow?.title?.trim() || "",
    };
  }
  if (scene === "library") {
    const section = libraryTab();
    return { id: `workbench-library-${section}`, scene, section };
  }
  const titleKey = sceneLabels[scene];
  return titleKey ? { id: `workbench-scene-${scene}`, scene, titleKey } : null;
});

export function trackWorkbenchTabs(
  enabled: () => boolean,
  options: { includeSettings?: () => boolean } = {},
): void {
  let previousAccount: string | null = null;
  effect(() => {
    const account = accountStatus()?.userId ?? null;
    const raw = enabled() ? currentTarget() : null;
    const current = raw && raw.scene === "settings" && options.includeSettings && !options.includeSettings()
      ? null
      : raw;
    untracked(() => {
      if (previousAccount && account !== previousAccount) tabs.set([]);
      previousAccount = account;
      if (!current) return;
      const open = tabs();
      const existing = open.find(tab =>
        tab.id === current.id || (current.scene === "library" && tab.scene === "library"),
      );
      if (!existing) {
        tabs.set([...open, current]);
      } else if (current.scene === "library" && existing.scene === "library") {
        if (current.section !== existing.section || current.id !== existing.id) {
          tabs.set(open.map(tab => tab.id === existing.id ? { ...current, pinned: tab.pinned } : tab));
        }
      } else if (current.scene === "sessions" && existing.scene === "sessions"
        && (current.title && current.title !== existing.title || current.workspaceId !== existing.workspaceId)) {
        tabs.set(open.map(tab => tab.id === current.id
          ? { ...current, pinned: tab.pinned, title: current.title || existing.title } : tab));
      }
    });
  });
  // Keep every open session tab (including background tabs) in sync when
  // session lists or fleet navigator snapshots update a session's title.
  effect(() => {
    if (!enabled()) return;
    sessions();
    fleetNavigator();
    fleetActive();
    deviceContext();
    untracked(() => {
      const open = tabs();
      if (!open.some(tab => tab.scene === "sessions")) return;
      let changed = false;
      const updated = open.map(tab => {
        if (tab.scene !== "sessions") return tab;
        const latest = resolvedSessionTitle(tab.sessionId, tab.deviceId);
        if (!latest || latest === tab.title) return tab;
        changed = true;
        return { ...tab, title: latest };
      });
      if (changed) tabs.set(updated);
    });
  });
}

function titleOf(target: WorkbenchTarget): string {
  if (target.scene === "sessions") return target.title || tr("nav.newSession");
  if (target.scene === "library") return tr(`library.${target.section}`);
  return tr(target.titleKey);
}

function iconOf(target: WorkbenchTarget): IconName {
  if (target.scene === "library") return LIBRARY_TAB_ICONS[target.section];
  return sceneIcons[target.scene] ?? "message-circle";
}

function activate(tab: WorkbenchTarget, after?: () => void): void {
  navigateScene(tab.scene, () => {
    if (tab.scene === "sessions") selectSession(tab.sessionId, tab.deviceId, tab.workspaceId);
    if (tab.scene === "library") libraryTab.set(tab.section);
    after?.();
  });
}

function dismiss(id: string): void {
  const open = tabs();
  const index = open.findIndex(tab => tab.id === id);
  if (index < 0) return;
  const remove = () => tabs.update(current => current.filter(tab => tab.id !== id));
  if (currentTarget()?.id !== id) {
    remove();
    return;
  }
  const next = open[index + 1] ?? open[index - 1];
  if (next) activate(next, remove);
  else navigateScene("sessions", () => { closeSessionView(); remove(); });
}

function dismissOthers(id: string): void {
  const target = tabs().find(tab => tab.id === id);
  if (!target) return;
  const keep = () => tabs.update(current => current.filter(tab => tab.id === id || tab.pinned));
  if (currentTarget()?.id === id) {
    keep();
  } else {
    activate(target, keep);
  }
}

function togglePin(id: string): void {
  tabs.update(open => open.map(tab => tab.id === id ? { ...tab, pinned: !tab.pinned } : tab)
    .sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned))));
}

function tabMenuItems(target?: WorkbenchTarget): DropdownMenuItem[] {
  if (!target) return [];
  const items: DropdownMenuItem[] = [
    { id: "pin-tab", label: tr(target.pinned ? "workbench.unpinTab" : "workbench.pinTab"),
      icon: "pin", accessibilityLabel: "workbench-pin-tab", onSelect: () => togglePin(target.id) },
    { id: "close-tab", label: tr("common.close"), icon: "close", accessibilityLabel: "workbench-close-tab",
      onSelect: () => dismiss(target.id) },
  ];
  if (tabs().some(tab => tab.id !== target.id && !tab.pinned)) {
    items.push({
      id: "close-other-tabs",
      label: tr("files.closeOtherTabs"),
      icon: "copy-x",
      accessibilityLabel: "workbench-close-other-tabs",
      separator: true,
      onSelect: () => dismissOthers(target.id),
    });
  }
  return items;
}

export function closeActiveWorkbenchTab(): void {
  const id = currentTarget()?.id;
  if (id) dismiss(id);
}

export function moveWorkbenchSelection(delta: number): void {
  const open = tabs();
  if (open.length < 2) return;
  const index = open.findIndex(tab => tab.id === currentTarget()?.id);
  const next = open[(Math.max(0, index) + delta + open.length) % open.length];
  if (next) activate(next);
}

export function WorkbenchTabs(props: { onNewSession?: () => void } = {}) {
  const menu = signal<{ id: string; position: Point } | null>(null);
  const menuTab = computed(() => tabs().find(tab => tab.id === menu()?.id));
  const stripWidth = signal(0);
  const viewport = signal<Size>({ width: 0, height: 0 });
  const scrollOffset = signal(0);
  const scrollRef = signal<ScrollRef | null>(null);
  const tabHeight = computed(() => sizeToken("control.tabGroup.itemHeightSm", componentAppearance()));
  const tabIconSize = computed(() => sizeToken("control.icon.sizeXs", componentAppearance()));
  const newTabWidth = () => (props.onNewSession ? tabHeight() + space.xs : 0);
  // Measure available width from the outer strip (excluding `+`) so showing inline
  // scroll buttons never causes oscillation when the window widens back past overflow.
  const availableScrollWidth = computed(() => Math.max(0, stripWidth() - newTabWidth()));
  const dividerStride = computed(() =>
    sizeToken("border.width.default", componentAppearance()) + sizeToken("space.1", componentAppearance()),
  );
  const metrics = computed(() => computeWorkbenchTabMetrics({
    count: tabs().length,
    availableWidth: availableScrollWidth(),
    tabHeight: tabHeight(),
    dividerStride: dividerStride(),
    contentPaddingX: space.xs,
  }));
  const overflows = computed(() => metrics().overflows);
  const contentWidth = computed(() => metrics().contentWidth);
  const scrollLimit = computed(() => {
    if (!overflows()) return 0;
    const viewWidth = viewport().width;
    if (viewWidth <= 0) return 0;
    return Math.max(0, contentWidth() - viewWidth);
  });
  const scrollPosition = computed(() => computeClampedScrollX(scrollOffset(), scrollLimit()));
  const arrowSize = computed(() => Math.min(
    tabHeight(),
    viewport().height || tabHeight(),
    availableScrollWidth() > 0 ? availableScrollWidth() / 3 : tabHeight(),
  ));
  const syncScrollTo = (x: number, animated = false) => {
    const node = scrollRef();
    if (!node) return;
    node.scrollTo({ x, animated });
    if (!animated) {
      // Native macOS NSScrollView does not auto-clamp bounds.origin.x or emit
      // onScroll when the viewport widens back past contentWidth, so keep local
      // offset synchronized with explicit non-animated scrollTo commands.
      scrollOffset.set(x);
    }
  };
  const scrollByPage = (direction: number) => {
    const step = Math.max(arrowSize(), viewport().width - arrowSize());
    const x = computeClampedScrollX(scrollPosition() + direction * step, scrollLimit());
    syncScrollTo(x, !motionReduced());
  };
  const scrollButton = (side: "left" | "right") => {
    const left = side === "left";
    const label = () => tr(left ? "workbench.scrollLeft" : "workbench.scrollRight");
    const iconSize = () => Math.min(space.lg, Math.max(10, Math.round(arrowSize() * 0.55)));
    return <If when={overflows() && arrowSize() >= 18 && (left ? scrollPosition() : scrollLimit() - scrollPosition()) > 1}>
      <IconButton icon={left ? "chevron-left" : "chevron-right"} boxSize={arrowSize()} shape="circle"
        iconSize={iconSize()} iconColor={palette().text}
        style={{ flexShrink: 0, backgroundColor: palette().surfaceTertiary }}
        testID={`workbench-scroll-${side}`} accessibilityLabel={label()} tooltip={label()}
        onPress={() => scrollByPage(left ? -1 : 1)} />
    </If>;
  };
  const activeTabId = () => currentTarget()?.id ?? "";

  // Synchronize the native Scroll offset whenever the scrollable range shrinks
  // (pane widens, tabs close, or overflow ends). Prevents macOS AppKit Scroll
  // from staying stranded at a stale non-zero offset after widening back.
  let prevLimit = 0;
  let pendingZeroSync = false;
  effect(() => {
    const node = scrollRef();
    const limit = scrollLimit();
    const current = scrollOffset();
    const viewWidth = viewport().width;
    const totalWidth = contentWidth();
    if (!node) return;
    untracked(() => {
      if (limit <= 0) {
        if (current > 0.5 || prevLimit > 0 || pendingZeroSync) {
          syncScrollTo(0, false);
          pendingZeroSync = viewWidth > 0 && viewWidth < totalWidth - 1;
        }
        prevLimit = 0;
        return;
      }
      pendingZeroSync = false;
      prevLimit = limit;
      if (current > limit + 0.5) {
        syncScrollTo(limit, false);
      }
    });
  });

  // Auto-scroll the active tab into view when switched, entering overflow, or
  // when the viewport narrows — without fighting manual horizontal scrolling
  // or pushing the active tab's leading edge out of view on very narrow panes.
  let lastRevealKey = "";
  let lastRevealViewport = 0;
  let lastRevealTab = "";
  let lastRevealIndex = -1;
  effect(() => {
    const node = scrollRef();
    const id = activeTabId();
    const list = tabs();
    const activeIndex = id ? list.findIndex(tab => tab.id === id) : -1;
    const viewWidth = viewport().width;
    const limit = scrollLimit();
    const tabWidth = metrics().tabWidth;
    if (!node || !id || activeIndex < 0 || viewWidth <= 0 || limit <= 0) {
      if (limit <= 0) {
        lastRevealKey = "";
        lastRevealViewport = viewWidth;
        lastRevealTab = "";
        lastRevealIndex = -1;
      }
      return;
    }
    const key = `${id}|${activeIndex}|${tabWidth}|${Math.round(viewWidth)}`;
    const tabChanged = id !== lastRevealTab;
    const indexChanged = activeIndex !== lastRevealIndex;
    const viewportShrank = lastRevealViewport > 0 && viewWidth < lastRevealViewport - 1;
    if (key === lastRevealKey) return;
    if (!tabChanged && !indexChanged && !viewportShrank && lastRevealTab === id) {
      lastRevealKey = key;
      lastRevealViewport = viewWidth;
      return;
    }
    lastRevealKey = key;
    lastRevealViewport = viewWidth;
    lastRevealTab = id;
    lastRevealIndex = activeIndex;
    untracked(() => {
      const span = computeWorkbenchTabSpan({
        index: activeIndex,
        tabWidth,
        dividerStride: dividerStride(),
        contentPaddingX: space.xs,
      });
      const currentX = scrollPosition();
      const targetX = computeRevealScrollX({
        revealLeft: span.revealLeft,
        revealRight: span.revealRight,
        viewportWidth: viewWidth,
        currentX,
        maxScrollX: limit,
      });
      if (Math.abs(targetX - currentX) > 1) {
        syncScrollTo(targetX, false);
      }
    });
  });

  return <UiTheme.Provider value={componentAppearance()}>
    <View
      testID="workbench-tabs"
      onLayout={event => {
        const w = Math.floor(event.bounds.size.width);
        if (w > 0 && w !== untracked(stripWidth)) stripWidth.set(w);
      }}
      style={{
        position: "relative",
        flex: 1,
        minWidth: 0,
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "stretch",
        gap: space.xs,
      }}
    >
      {scrollButton("left")}
      <Scroll wheelLineHeight={desktopWheelLineHeight()} testID="workbench-tab-scroll" horizontal smoothWheel scrollbar={false}
        scrollEventThrottle={16}
        ref={node => { scrollRef.set(node); }}
        onLayout={event => {
          const next = event.bounds.size;
          const prev = untracked(viewport);
          if (Math.abs(next.width - prev.width) > 0.5 || Math.abs(next.height - prev.height) > 0.5) {
            viewport.set(next);
          }
        }}
        onScroll={event => {
          const next = Math.max(0, Math.round(event.offset.x));
          if (next !== untracked(scrollOffset)) scrollOffset.set(next);
        }}
        style={{ minWidth: 0, flexShrink: 1, alignSelf: "stretch" }}
        contentStyle={{ flexDirection: "row", alignItems: "center" }}>
        <View style={{ flexDirection: "row", flexShrink: 0, paddingHorizontal: space.xs }}>
          <DocumentTabs label={tr("workbench.tabs")} shape="row"
            tabWidth={metrics().tabWidth}
            items={tabs().map(target => {
              const active = target.id === currentTarget()?.id;
              return {
                id: target.id,
                label: titleOf(target),
                labelTestID: target.scene === "sessions" && active ? "session-title" : undefined,
                leading: <Icon name={iconOf(target)} size={tabIconSize()} color={active ? palette().text : palette().textMuted} />,
                trailing: target.pinned ? <Icon name="pin" size={tabIconSize()} color={palette().textSecondary} /> : undefined,
                closeLabel: tr("workbench.closeTab", { title: titleOf(target) }),
              };
            })}
            activeId={currentTarget()?.id ?? null}
            onSelect={id => {
              const target = tabs().find(tab => tab.id === id);
              if (target && currentTarget()?.id !== id) activate(target);
            }}
            onClose={dismiss}
            onContextMenu={(id, position) => menu.set({ id, position })}
          />
        </View>
      </Scroll>
      {scrollButton("right")}
      <If when={Boolean(props.onNewSession)}>
        <IconButton
          icon="plus"
          boxSize={tabHeight()}
          iconSize={space.lg}
          testID="workbench-new-tab"
          accessibilityLabel={tr("nav.newSession")}
          tooltip={tr("nav.newSession")}
          onPress={() => props.onNewSession?.()}
        />
      </If>
    </View>
    <ContextMenuOverlay open={Boolean(menuTab())} position={menu()?.position ?? null}
      items={tabMenuItems(menuTab())} onClose={() => menu.set(null)} />
  </UiTheme.Provider>;
}

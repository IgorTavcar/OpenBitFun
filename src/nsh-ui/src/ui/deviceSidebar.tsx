// The sidebar's device tree (wave 23, owner direction): online runtime devices
// of the account → their workspaces → their sessions, the way the Tauri client's
// navigation panel laid them out, drawn in the NSH chrome language (visual
// spec §3 "Sidebar row", "Device rows"). Offline devices stay out of the
// sidebar (they remain listed in Settings › Account › Devices). A signed-out or
// single-online-device user sees this device's workspaces with no device header.
//
// Display only. The rows, their order (active sessions first, then newest;
// assistant workspaces first, then active / most recently used workspaces),
// states and the action gates are the backend's: the fleet navigator through
// `deviceTree()`, or the host's own catalogue without the fleet layer. The only
// local state is which rows are folded and how many sessions a workspace shows.
// On a phone the same tree is the session list scene, with touch-sized rows.

import { cleanup, computed, effect, platform, signal, Text, untracked, View, type JSX, type Point, type ViewRef } from "nsh";
import { TextLabel, UiTheme, textRecipe } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { NavigationHeading, NavigationItem, NavigationLabel } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { backendConnection, fleetActive, invokeCommand, invokeRawCommand, listenEvent } from "../bridge";
import { assistantAvatarWritten } from "../assistantStore";
import { agentLabel, isAcpAgentType } from "../agentModeStore";
import type { SessionPage, WorkspaceRecord } from "../api";
import { EXTERNAL_SESSION_NAMES, externalSessionPreferencesChanged } from "../externalSessionHistory";
import { isAssistantWorkspace, isRemoteWorkspace } from "../shared/workspaceUtils";
import { tr } from "../i18n";
import {
  activeSessionDevice,
  activeSessionId,
  activeWorkspaceId,
  collapsedWorkspaces,
  deviceContext,
  forgetRecentWorkspace,
  openRecentWorkspace,
  recentWorkspaces,
  refreshSessionsSilently,
  revealedDevice,
  selectWorkspace,
  sessionAgentTypes,
  sessionKey,
  secondarySessionDevice,
  secondarySessionId,
  splitPaneOpen,
  workspacesLoaded,
  workspaceNavigatorOutdated,
} from "../state";
import {
  SESSION_PAGE,
  deviceTree,
  loadLocalWorkspace,
  loadWorkspaceSessions,
  newSessionHere,
  openSessionRow,
  projectWorkspaceSessionPage,
  remoteWorkspaceHost,
  sessionTarget,
  workspaceTarget,
  type DeviceTreeNode,
} from "../deviceTree";
import { deviceCanCreateWorkspace, deviceMenuItems, newWorkspaceOn } from "../deviceActions";
import { compactLayout, componentChromeAppearance, layout, palette, radii, space, textStyle } from "../theme";
import { formatCompactRelativeTime, formatPercent, formatRelativeTime } from "../format";
import { StateMark, deviceException, deviceGlyphIcon, stateColor, type MarkState } from "./fleet";
import { Icon, type IconName } from "./icons";
import { MOTION_DURATION, SmoothDisclosure, Spinner, animateLayout, paintTransition, rotatingChevronStyle } from "./motion";
import { ContextMenuOverlay, DropdownMenu, pushToast, type DropdownMenuItem } from "./overlays";
import { createContextMenuTrigger } from "./touchInteraction";
import { Badge, Button, IconButton, TooltipBubble } from "./primitives";
import { externalSessionSourceLabel } from "../externalSession";
import { sessionMenuItems } from "./sessionActions";
import { AssistantAvatar, assistantAvatarPreset, DEFAULT_ASSISTANT_AVATAR } from "./studio";
import { defaultWorkspaceIcon, workspaceGlyphIcon, workspaceMenuItems } from "./workspaceActions";

type TreeWorkspace = DeviceTreeNode["workspaces"][number];
type TreeSession = TreeWorkspace["sessions"][number];

/** Sessions a workspace shows initially before "Show more". */
const SESSION_PREVIEW = 3;
/** Additional sessions revealed on each "Show more" press. */
const SESSION_MORE_STEP = 5;
/** One indent step: a 16 glyph plus its 8 gap, so a child's glyph sits under its parent's name. */
const INDENT = space.xxl;

/** Devices the user folded or unfolded here; unset follows the device's state. */
const deviceFold = signal<Record<string, boolean>>({});
/** Number of sessions currently revealed per workspace (unset defaults to `SESSION_PREVIEW`). */
const workspaceVisibleCount = signal<Record<string, number>>({});
/** Workspaces whose own catalogue was read once (without the fleet layer). */
const localCatalogueRead = new Set<string>();

/** A tablet or a phone has no hover: the row actions a pointer reveals on hover stay shown there. */
const touchFirst = platform.os === "ios" || platform.os === "android";
const alwaysShowRowActions = () => touchFirst || compactLayout();

function workspaceKey(deviceId: string, workspaceId: string): string {
  return `${deviceId}/${workspaceId}`;
}

function workspaceExpanded(deviceId: string, workspaceId: string): boolean {
  return collapsedWorkspaces()[workspaceKey(deviceId, workspaceId)] !== true;
}

function resetWorkspaceVisibleCount(key: string): void {
  if (!(key in workspaceVisibleCount())) return;
  workspaceVisibleCount.update(all => {
    const next = { ...all };
    delete next[key];
    return next;
  });
}

function resetDeviceVisibleCounts(deviceId: string): void {
  const prefix = `${deviceId}/`;
  const current = workspaceVisibleCount();
  if (!Object.keys(current).some(key => key.startsWith(prefix))) return;
  workspaceVisibleCount.update(all => {
    const next: Record<string, number> = {};
    for (const [key, count] of Object.entries(all)) {
      if (!key.startsWith(prefix)) next[key] = count;
    }
    return next;
  });
}

function toggleWorkspace(deviceId: string, workspaceId: string): void {
  const key = workspaceKey(deviceId, workspaceId);
  const folded = collapsedWorkspaces()[key] === true;
  resetWorkspaceVisibleCount(key);
  collapsedWorkspaces.update(current => {
    const next = { ...current };
    if (folded) delete next[key];
    else next[key] = true;
    return next;
  });
}

/** Devices start open unless they cannot answer (offline, stale, outdated). */
function deviceExpanded(node: DeviceTreeNode): boolean {
  return deviceFold()[node.deviceId] ?? deviceException(node.state) === null;
}

function workspaceIcon(workspace: TreeWorkspace, open: boolean): IconName {
  return workspaceGlyphIcon(workspace.iconGlyph, defaultWorkspaceIcon(workspace, open));
}

// The folder is the 16 px reference. Give narrow or open glyphs more room
// and the full, square server less, inside the same centered TreeRow slot.
const workspaceGlyphSizes: Partial<Record<IconName, number>> = {
  code: 18,
  bulb: 18,
  search: 18,
  flame: 18,
  hash: 18,
  play: 18,
  sun: 18,
  waveform: 18,
  "bar-chart": 18,
  smartphone: 17,
  star: 17,
  activity: 17,
  server: 15,
};

function WorkspaceRowIcon(props: { name: IconName; workspaceId: string; assistant?: boolean; avatar?: string | null }) {
  const preset = () => assistantAvatarPreset(props.avatar);
  // Assistant identities take precedence over any old workspace glyph.
  const name = () => props.assistant ? "agent" : props.name;
  return (
    <If when={props.assistant && preset() !== DEFAULT_ASSISTANT_AVATAR} else={
      <Icon
        testID={`sidebar-workspace-icon-${props.workspaceId}-${name()}`}
        name={name()}
        size={workspaceGlyphSizes[name()] ?? space.lg}
        color={palette().chromeTextMuted}
      />
    }>
      <AssistantAvatar avatar={preset()} size={space.lg} testID={`sidebar-workspace-avatar-${props.workspaceId}-${preset()}`} />
    </If>
  );
}

// ── Building blocks ──────────────────────────────────────────────────────────

function TreeRow(props: {
  indent: number;
  active?: boolean;
  accessibilityLabel: string;
  testID?: string;
  expanded?: boolean;
  disabledReason?: string;
  onPress: () => void;
  onHover?: (hovered: boolean) => void;
  /** The 16 px glyph slot; a row without one (a device header) starts at its text. */
  leading?: JSX.Element;
  children: JSX.Element;
  trailing?: JSX.Element;
  /** Right-clicking the row opens these at the cursor: the row's ⋯ menu. */
  contextMenuItems?: () => ReadonlyArray<DropdownMenuItem>;
  /** The context menu opened or closed (keeps the row's hover actions shown). */
  onContextMenuOpenChange?: (open: boolean) => void;
}) {
  const contextAt = signal<Point | null>(null);
  const contextMounted = signal(false);
  const setContextAt = (point: Point | null) => {
    if (point !== null) contextMounted.set(true);
    contextAt.set(point);
    props.onContextMenuOpenChange?.(point !== null);
  };
  const contextTrigger = createContextMenuTrigger(pos => setContextAt(pos));
  return (
    <>
      <NavigationItem
        label={props.accessibilityLabel}
        testID={props.testID}
        height={compactLayout() ? layout.touchTarget : undefined}
        surfaceHeight={compactLayout() ? layout.phoneFieldHeight : undefined}
        indent={props.indent}
        selected={props.active}
        expanded={props.expanded}
        disabledReason={props.disabledReason}
        tooltip={props.disabledReason && !compactLayout() ? <TooltipBubble text={props.disabledReason} /> : undefined}
        onPress={props.onPress}
        onHover={props.onHover}
        onContextMenu={props.contextMenuItems ? contextTrigger.onContextMenu : undefined}
        onLongPress={props.contextMenuItems ? contextTrigger.onLongPress : undefined}
        leading={props.leading}
        actions={props.trailing}
      >
        {props.children}
      </NavigationItem>
      <If when={Boolean(props.contextMenuItems) && contextMounted()}>
        <ContextMenuOverlay
          open={Boolean(props.contextMenuItems && contextAt())}
          position={contextAt()}
          items={props.contextMenuItems?.() ?? []}
          onClose={() => setContextAt(null)}
          onExitComplete={() => {
            if (untracked(contextAt) === null) contextMounted.set(false);
          }}
        />
      </If>
    </>
  );
}

/**
 * Hover actions: drawn only while the row is hovered or one of its menus is
 * open, so a quiet row gives its whole width to the title.
 */
function HoverActions(props: { visible: boolean; children: JSX.Element }) {
  return (
    <If when={props.visible}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair, flexShrink: 0 }}>{props.children}</View>
    </If>
  );
}

/** A row's ⋯ menu on the chrome surface. */
function RowMenuButton(props: {
  items: () => ReadonlyArray<DropdownMenuItem>;
  accessibilityLabel: string;
  tooltip: string;
  label?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const open = signal(false);
  const mounted = signal(false);
  const anchor = signal<ViewRef | null>(null);
  const setOpen = (next: boolean) => {
    if (next) mounted.set(true);
    open.set(next);
    if (next) props.onOpenChange?.(true);
  };
  return (
    <View ref={el => anchor.set(el)} style={{ flexShrink: 0 }}>
      <If when={props.label} else={
        <IconButton icon="more" size={compactLayout() ? "sm" : "xs"} surface="chrome" active={open()}
          tooltip={props.tooltip} accessibilityLabel={props.accessibilityLabel} onPress={() => setOpen(!open())} />
      }>
        {label => <Button label={label()} size="xs" variant="ghost" surface="chrome" trailingIcon="chevron-down"
          tooltip={props.tooltip} accessibilityLabel={props.accessibilityLabel} onPress={() => setOpen(!open())} />}
      </If>
      <If when={mounted()}>
        <DropdownMenu
          open={open()}
          anchor={anchor()}
          align="start"
          items={props.items()}
          onClose={() => setOpen(false)}
          onExitComplete={() => {
            if (!untracked(open)) mounted.set(false);
            props.onOpenChange?.(false);
          }}
        />
      </If>
    </View>
  );
}

function RowLabel(props: { text: string; weight?: "400" | "500" | "600"; muted?: boolean }) {
  return <NavigationLabel weight={props.weight ?? "500"} muted={props.muted}>{props.text}</NavigationLabel>;
}

/** A quiet row under a workspace ("Show more", "{n} more", "New session"). */
function QuietRow(props: { indent: number; icon?: IconName; label: string; accessibilityLabel: string; onPress: () => void }) {
  return (
    <TreeRow
      indent={props.indent}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      leading={props.icon ? <Icon name={props.icon} size={12} color={palette().chromeTextMuted} /> : <View />}
    >
      <Text style={{ ...textStyle("caption", { color: palette().chromeTextMuted }), flex: 1, minWidth: 0, numberOfLines: 1 }}>
        {props.label}
      </Text>
    </TreeRow>
  );
}

// ── Rows ─────────────────────────────────────────────────────────────────────

/** A quiet state: idle and stopped sessions draw no mark (one mark per row, only when it says something). */
function shownMark(mark: MarkState): MarkState | null {
  return mark === "idle" || mark === "stopped" ? null : mark;
}

/** Live active states that stay visible ahead of the collapsed preview cap. */
function isLiveActiveMark(mark: MarkState): boolean {
  return mark === "needs_you" || mark === "working" || mark === "queued";
}

function SessionRow(props: { node: DeviceTreeNode; workspaceId: string; row: TreeSession; indent: number; onNavigate?: () => void }) {
  const hovered = signal(false);
  const menuOpen = signal(false);
  const agent = () => sessionAgentTypes()[sessionKey(props.row.sessionId, fleetActive() ? props.node.deviceId : "")]
    ?? props.row.agentType;
  const active = () =>
    (activeSessionId() === props.row.sessionId && (!fleetActive() || activeSessionDevice() === props.node.deviceId)) ||
    (splitPaneOpen() &&
      secondarySessionId() === props.row.sessionId &&
      (!fleetActive() || secondarySessionDevice() === props.node.deviceId));
  return (
    <TreeRow
      indent={props.indent}
      testID={`sidebar-session-${props.row.sessionId}`}
      active={active()}
      accessibilityLabel={props.row.title}
      onHover={value => hovered.set(value)}
      onPress={() => {
        openSessionRow(props.row.sessionId, props.node.deviceId, props.workspaceId);
        props.onNavigate?.();
      }}
      leading={<If when={shownMark(props.row.mark)}>{mark => <StateMark state={mark()} />}</If>}
      contextMenuItems={() => sessionMenuItems(sessionTarget(props.row, props.node.deviceId, props.workspaceId))}
      onContextMenuOpenChange={open => menuOpen.set(open)}
      trailing={
        <If
          when={hovered() || menuOpen() || alwaysShowRowActions()}
          else={
            <If when={props.row.ageMs ? formatCompactRelativeTime(props.row.ageMs) : ""}>
              {age => (
                <TextLabel
                  testID={`sidebar-session-age-${props.row.sessionId}`}
                  tone="muted"
                  style={{
                    ...textRecipe("type.meta"),
                    fontVariant: ["tabular-nums"],
                    flexShrink: 0,
                    opacity: 0.72,
                    paddingLeft: space.xs,
                    userSelect: "none",
                  }}
                >
                  {age()}
                </TextLabel>
              )}
            </If>
          }
        >
          <HoverActions visible={true}>
            <RowMenuButton
              items={() => sessionMenuItems(sessionTarget(props.row, props.node.deviceId, props.workspaceId))}
              accessibilityLabel={`sidebar-session-actions-${props.row.sessionId}`}
              tooltip={tr("session.actions")}
              onOpenChange={open => menuOpen.set(open)}
            />
          </HoverActions>
        </If>
      }
    >
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <NavigationLabel selected={active() || props.row.mark === "done"}>{props.row.title}</NavigationLabel>
        <If when={Boolean(props.row.importedSource || props.row.source)}>
          <Badge
            label={externalSessionSourceLabel(props.row.importedSource || props.row.source || "")}
            size="xs"
            surface="chrome"
            accessibilityLabel={tr("session.importedSource", { source: externalSessionSourceLabel(props.row.importedSource || props.row.source || "") })}
          />
        </If>
        <If when={!props.row.importedSource && !props.row.source && isAcpAgentType(agent())}>
          <Badge
            label={agentLabel(agent()!)}
            size="xs"
            surface="chrome"
            accessibilityLabel={`acp-session-badge-${props.row.sessionId}`}
          />
        </If>
      </View>
    </TreeRow>
  );
}

function WorkspaceBranch(props: { node: DeviceTreeNode; workspace: TreeWorkspace; avatar?: string; indent: number; onNavigate?: () => void }) {
  const hovered = signal(false);
  const menuOpen = signal(false);
  const assistant = () => isAssistantWorkspace({ workspaceKind: props.workspace.kind });
  const target = () => ({ ...workspaceTarget(props.node, props.workspace), assistantAvatar: props.avatar });
  const key = () => workspaceKey(props.node.deviceId, props.workspace.workspaceId);
  const unavailable = () => props.workspace.directoryUnavailable === true;
  const open = () => !unavailable() && workspaceExpanded(props.node.deviceId, props.workspace.workspaceId);
  const visibleLimit = () => workspaceVisibleCount()[key()] ?? SESSION_PREVIEW;
  const filtered = signal<{ source: string; page: SessionPage } | null>(null);
  const sources = signal<string[] | null>(null);
  const discovery = signal<"idle" | "loading" | "warning" | "failed" | "unsupported">("idle");
  let request = 0;
  cleanup(() => { request += 1; });
  const remote = () => isRemoteWorkspace({
    id: props.workspace.workspaceId, name: props.workspace.name, rootPath: props.workspace.rootPath,
    workspaceKind: props.workspace.kind, sshHost: props.workspace.sshHost, connectionId: props.workspace.connectionId,
  });
  const externalHistorySupported = () => !remote() && props.workspace.kind !== "assistant";
  const selectedSource = () => filtered()?.source;
  const catalogRows = () => {
    const page = filtered()?.page;
    return page ? projectWorkspaceSessionPage(page, props.node.deviceId) : props.workspace.sessions;
  };
  const leadingActiveCount = () => {
    const list = catalogRows();
    let count = 0;
    while (count < list.length && isLiveActiveMark(list[count]!.mark)) count += 1;
    return count;
  };
  const collapsedActiveMark = (): MarkState | null => {
    const first = props.workspace.sessions[0]?.mark;
    return first && isLiveActiveMark(first) ? first : null;
  };
  const effectiveLimit = () => Math.max(visibleLimit(), leadingActiveCount());
  const rows = () => catalogRows().slice(0, effectiveLimit());
  const hasMoreLoaded = () => catalogRows().length > effectiveLimit();
  const unlisted = () => Math.max(0,
    (filtered()?.page.totalTopLevelCount ?? props.workspace.total) - catalogRows().length);
  async function readCatalog(
    refresh: boolean,
    source = selectedSource(),
    count = Math.max(SESSION_PAGE, visibleLimit()),
    revealing = false,
  ): Promise<boolean> {
    if (!externalHistorySupported()) return false;
    const ticket = ++request;
    const connection = backendConnection();
    const deviceId = props.node.deviceId;
    const workspaceId = props.workspace.workspaceId;
    const isCurrent = () => request === ticket && backendConnection() === connection && key() === workspaceKey(deviceId, workspaceId);
    if (source || (refresh && sources()?.length)) discovery.set("loading");
    let page = await loadWorkspaceSessions(deviceId, workspaceId, count, { source, refreshExternalDiscovery: refresh });
    if (!isCurrent()) return false;
    if (!refresh && (page?.discoveryPending || (revealing && page?.discoverySources?.length))) {
      sources.set(page.discoverySources ?? sources());
      discovery.set("loading");
      refresh = true;
      page = await loadWorkspaceSessions(deviceId, workspaceId, count, { source, refreshExternalDiscovery: true });
      if (!isCurrent()) return false;
    }
    if (!page || (refresh && page.discoveryPending)) {
      discovery.set("failed");
      return false;
    }
    if ((refresh && !page.discoveryRefreshed) || (source && page.catalogQuery?.source !== source)) {
      discovery.set("unsupported");
      return false;
    }
    if (page.discoverySources) sources.set(page.discoverySources);
    if (source && source !== "openbitfun" && !page.discoverySources?.includes(source)) {
      return readCatalog(false, "", count);
    }
    filtered.set(source ? { source, page } : null);
    discovery.set(page.discoveryWarnings?.length || page.discoveryDiagnostics?.length ? "warning" : "idle");
    if (refresh && !fleetActive() && current()) void refreshSessionsSilently();
    return true;
  }
  const hasMore = () => hasMoreLoaded() || unlisted() > 0;
  const canShowLess = () => {
    const baseline = Math.max(SESSION_PREVIEW, leadingActiveCount());
    return !hasMore() && visibleLimit() > baseline && catalogRows().length > baseline;
  };
  const loadingMore = signal(false);
  /** Shows the next sessions: those already read first, then the next page from the device that owns the workspace. */
  const showMore = async () => {
    const k = key();
    const next = effectiveLimit() + SESSION_MORE_STEP;
    if (next > catalogRows().length && unlisted() > 0) {
      loadingMore.set(true);
      try {
        const count = Math.max(next, catalogRows().length + SESSION_PAGE);
        if (selectedSource()) {
          if (!await readCatalog(false, selectedSource(), count)) return;
        } else {
          await loadWorkspaceSessions(props.node.deviceId, props.workspace.workspaceId, count);
        }
      } finally {
        loadingMore.set(false);
      }
    }
    workspaceVisibleCount.update(all => ({ ...all, [k]: next }));
  };
  const current = () =>
    activeWorkspaceId() === props.workspace.workspaceId && (!fleetActive() || deviceContext() === props.node.deviceId);
  const newSession = () => {
    if (unavailable()) return;
    void newSessionHere(props.workspace.workspaceId, props.node.deviceId, { reuseBlank: true });
    props.onNavigate?.();
  };
  // Without the fleet layer a workspace other than the selected one reads its
  // own catalogue when it is open; the fleet index already carries the rows.
  effect(() => {
    // After the first workspace read, so the selected workspace (read in full by `loadSessions`) is known.
    if (fleetActive() || !workspacesLoaded() || !open() || current()) return;
    const id = props.workspace.workspaceId;
    if (localCatalogueRead.has(id)) return;
    localCatalogueRead.add(id);
    untracked(() => void loadLocalWorkspace(id));
  });
  // Sessions and quiet rows share the workspace's indent so their 16 px leading
  // slot sits directly under the workspace icon (for any active StateMark) and
  // their labels align vertically with the workspace title without a 24 px gap.
  // Probe the selected workspace once. Other rows scan when explicitly
  // revealed. Source settings invalidate only the affected device's views.
  let observed = false;
  let observedConnection: ReturnType<typeof backendConnection> | undefined;
  let observedRevision = untracked(externalSessionPreferencesChanged)?.revision ?? 0;
  effect(() => {
    const connection = backendConnection();
    if (observedConnection !== connection) {
      if (observedConnection) {
        request += 1;
        sources.set(null);
        filtered.set(null);
        discovery.set("idle");
      }
      observedConnection = connection;
      observed = false;
    }
    if (!open() || !externalHistorySupported() || !workspacesLoaded()) return;
    const change = externalSessionPreferencesChanged();
    const changed = change && change.revision !== observedRevision && (!fleetActive() || change.deviceId === props.node.deviceId);
    if (changed) observedRevision = change.revision;
    if (changed || (current() && !observed)) {
      observed = true;
      untracked(() => void readCatalog(Boolean(changed)));
    }
  });
  const childIndent = () => props.indent;
  const host = () => remoteWorkspaceHost(props.workspace);
  const hasBranchBody = () =>
    (externalHistorySupported() && discovery() !== "idle") ||
    (Boolean(selectedSource()) && !rows().length && discovery() === "idle") ||
    rows().length > 0 ||
    hasMore() ||
    canShowLess();
  return (
    <View accessibilityLabel={`sidebar-workspace-${props.workspace.workspaceId}`}>
      <SmoothDisclosure
        open={() => open() && hasBranchBody()}
        contentGap={layout.navItemGap}
        content={() => (
          <View style={{ gap: layout.navItemGap }}>
            <If when={externalHistorySupported() && discovery() !== "idle"}>
              <QuietRow indent={childIndent()} accessibilityLabel={`sidebar-source-refresh-${props.workspace.workspaceId}`}
                label={tr(discovery() === "failed" ? "sessions.externalDiscoveryRetry" :
                  discovery() === "unsupported" ? "sessions.externalHistoryUpdateHost" :
                  discovery() === "warning" ? "sessions.externalDiscoveryPartial" : "sessions.externalDiscoveryLoading")}
                onPress={() => { if (discovery() !== "loading") void readCatalog(true); }} />
            </If>
            <If when={Boolean(selectedSource()) && !rows().length && discovery() === "idle"}>
              <Text style={{ ...textStyle("caption", { color: palette().chromeTextMuted }),
                paddingLeft: childIndent() + space.xl }}>{tr("sessions.externalDiscoveryEmpty")}</Text>
            </If>
            <If when={rows().length > 0 || hasMore() || canShowLess()}>
              <View style={{ gap: layout.navItemGap }}>
                <Each of={rows()} key={row => row.sessionId}>
                  {row => (
                    <SessionRow
                      node={props.node}
                      workspaceId={props.workspace.workspaceId}
                      row={row()}
                      indent={childIndent()}
                      onNavigate={props.onNavigate}
                    />
                  )}
                </Each>
                <If when={hasMore() || canShowLess()}>
                  <QuietRow
                    indent={childIndent()}
                    label={
                      loadingMore()
                        ? tr("common.loading")
                        : hasMore()
                          ? unlisted() > 0 && !hasMoreLoaded()
                            ? tr("allSessions.more", { count: unlisted() })
                            : tr("history.showMore")
                          : tr("common.showLess")
                    }
                    accessibilityLabel={`sidebar-show-more-${props.workspace.workspaceId}`}
                    onPress={() => {
                      if (loadingMore()) return;
                      animateLayout();
                      if (hasMore()) {
                        void showMore();
                        return;
                      }
                      const k = key();
                      workspaceVisibleCount.update(all => {
                        const next = { ...all };
                        delete next[k];
                        return next;
                      });
                    }}
                  />
                </If>
              </View>
            </If>
          </View>
        )}
      >
        <TreeRow
        indent={props.indent}
        testID={`sidebar-workspace-row-${props.workspace.workspaceId}`}
        accessibilityLabel={`sidebar-workspace-toggle-${props.workspace.workspaceId}`}
        disabledReason={unavailable() ? tr("workspace.directoryUnavailable") : undefined}
        expanded={open()}
        onHover={value => hovered.set(value)}
        contextMenuItems={() => workspaceMenuItems(target())}
        onContextMenuOpenChange={value => menuOpen.set(value)}
        onPress={() => {
          const unfolding = !open();
          toggleWorkspace(props.node.deviceId, props.workspace.workspaceId);
          if (unfolding && externalHistorySupported()) {
            observed = true;
            void readCatalog(Boolean(sources()?.length), selectedSource(), SESSION_PAGE, true);
          }
          if (!unfolding) {
            request += 1;
            discovery.set("idle");
          }
          // With no conversation open, unfolding a workspace makes it the place
          // the tools, the Library and a new session use; an open conversation
          // keeps its own workspace (peeking at another one never closes it).
          if (unfolding && activeSessionId() === null) {
            selectWorkspace(props.workspace.workspaceId, fleetActive() ? { deviceId: props.node.deviceId } : undefined);
          }
        }}
        leading={
          <If
            when={!assistant() && !unavailable() && hovered()}
            else={
              <WorkspaceRowIcon
                workspaceId={props.workspace.workspaceId}
                name={workspaceIcon(props.workspace, open())}
                assistant={assistant()}
                avatar={props.avatar}
              />
            }
          >
            <View style={rotatingChevronStyle(open())}>
              <Icon name="chevron-right" size={12} color={palette().chromeTextMuted} />
            </View>
          </If>
        }
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair, flexShrink: 0 }}>
            <If when={open() && externalHistorySupported() && Boolean(sources()?.length || selectedSource())}>
              <RowMenuButton
                label={selectedSource() === "openbitfun" ? "OpenBitFun" :
                  EXTERNAL_SESSION_NAMES[selectedSource() ?? ""] ?? tr("sessions.externalSourceAll")}
                accessibilityLabel={`sidebar-source-filter-${props.workspace.workspaceId}`}
                tooltip={tr("sessions.externalSourceFilter")}
                items={() => ["", "openbitfun", ...(sources() ?? [])].map(id => ({
                  id: id || "all",
                  accessibilityLabel: ["sidebar-source-option", props.workspace.workspaceId, id || "all"].join("-"),
                  label: !id ? tr("sessions.externalSourceAll") : (EXTERNAL_SESSION_NAMES[id] ?? (id === "openbitfun" ? "OpenBitFun" : id)),
                  active: (selectedSource() ?? "") === id,
                  onSelect: () => {
                    resetWorkspaceVisibleCount(key());
                    void readCatalog(false, id, SESSION_PAGE);
                  },
                }))}
              />
            </If>
            <If when={!open() && !unavailable() && !(hovered() || menuOpen() || alwaysShowRowActions())}>
              <If when={collapsedActiveMark()}>
                {mark => <StateMark testID={`sidebar-workspace-active-mark-${props.workspace.workspaceId}`} state={mark()} />}
              </If>
            </If>
            <HoverActions visible={unavailable() || hovered() || menuOpen() || alwaysShowRowActions()}>
              <If when={!unavailable()}>
                <IconButton
                  icon="plus"
                  size={compactLayout() ? "sm" : "xs"}
                  surface="chrome"
                  tooltip={tr("workspace.newSession")}
                  accessibilityLabel={`sidebar-new-session-${props.workspace.workspaceId}`}
                  onPress={newSession}
                />
              </If>
              <RowMenuButton
                items={() => workspaceMenuItems(target())}
                accessibilityLabel={`sidebar-workspace-actions-${props.workspace.workspaceId}`}
                tooltip={tr("workspace.actions")}
                onOpenChange={value => menuOpen.set(value)}
              />
            </HoverActions>
          </View>
        }
      >
        <If
          when={host()}
          else={<RowLabel text={props.workspace.name} weight={current() ? "600" : "500"} muted={unavailable()} />}
        >
          {remoteHost => (
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Text
                style={{
                  ...textStyle("label", { color: palette().chromeText }),
                  fontWeight: current() ? "600" : "500",
                  flexShrink: 0,
                  maxWidth: "65%",
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {props.workspace.name}
              </Text>
              <Text
                testID={`sidebar-workspace-host-${props.workspace.workspaceId}`}
                style={{
                  ...textStyle("label", { color: palette().chromeTextMuted }),
                  flex: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {`· ${remoteHost()}`}
              </Text>
            </View>
          )}
        </If>
        </TreeRow>
      </SmoothDisclosure>
    </View>
  );
}

/** The device's words on its header: an exception ("Offline · 3 h ago", "Update needed"), else its roll-up mark. */
function DeviceState(props: { node: DeviceTreeNode }) {
  const exception = () => deviceException(props.node.state);
  return (
    <If when={exception()} else={<If when={props.node.rollup}>{mark => <StateMark state={mark()} />}</If>}>
      {kind => (
        <Text
          style={{
            ...textStyle("caption", {
              color: stateColor(kind() === "update_required" ? "needs_you" : "idle"),
              tabular: true,
            }),
            flexShrink: 0,
            maxWidth: space.x6l * 2,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {kind() === "update_required"
            ? tr("device.updateNeeded")
            : props.node.asOfMs
              ? `${tr("state.offline")} · ${formatRelativeTime(props.node.asOfMs)}`
              : tr("state.offline")}
        </Text>
      )}
    </If>
  );
}

// TEMPORARY (dev diagnostics): show peer LAN/P2P/Relay mode and latency on the
// right of each sidebar device header to inspect Link routing during development.
// Set to `false` or comment out `<DevRouteTag />` before cutting a release.
const SHOW_DEV_ROUTE_TAG = true;

function devRouteText(node: DeviceTreeNode): string {
  if (!SHOW_DEV_ROUTE_TAG || node.isClient) return "";
  const kind = node.routeKind;
  if (kind === "local") return "";
  const mode =
    kind === "direct_lan"
      ? "LAN"
      : kind === "direct_ipv4" || kind === "direct_ipv6"
        ? "P2P"
        : kind === "relayed_server" || kind === "relayed_peer"
          ? "Relay"
          : "";
  const latency =
    typeof node.routeLatencyMs === "number" && Number.isFinite(node.routeLatencyMs) && node.routeLatencyMs >= 0
      ? `${Math.max(1, Math.round(node.routeLatencyMs))}ms`
      : "";
  if (mode && latency) return `${mode} · ${latency}`;
  return mode || latency;
}

// TEMPORARY (dev diagnostics): comment out before release.
function DevRouteTag(props: { node: DeviceTreeNode }) {
  const text = () => devRouteText(props.node);
  return (
    <If when={text()}>
      {label => (
        <Text
          testID={`sidebar-device-dev-route-${props.node.deviceId || "local"}`}
          style={{
            ...textStyle("micro", { color: palette().chromeTextMuted, tabular: true }),
            fontWeight: "500",
            flexShrink: 0,
            numberOfLines: 1,
          }}
        >
          {label()}
        </Text>
      )}
    </If>
  );
}

function DeviceUpdateControl(props: { node: DeviceTreeNode }) {
  const update = () => props.node.peerUpdate;
  const sending = signal(false);
  const phase = () => update()?.phase;
  const restarting = () => phase() === "restarting";
  const status = () => {
    if (restarting()) return tr("tree.peerUpdate.restarting");
    const percent = update()?.percent;
    return percent == null
      ? tr("tree.peerUpdate.downloading")
      : tr("tree.peerUpdate.progress", { progress: formatPercent(percent / 100) });
  };
  const start = async () => {
    const offered = update();
    if (!offered || sending()) return;
    sending.set(true);
    try {
      await invokeCommand<void>("fleet_update_peer", { deviceId: props.node.deviceId, version: offered.version });
    } catch {
      pushToast(tr("tree.peerUpdate.failed"), "error");
    } finally {
      sending.set(false);
    }
  };
  return (
    <>
      <If when={phase() === "available" || phase() === "failed"}>
        <IconButton
          icon="download"
          size="xs"
          shape="circle"
          variant="primary"
          surface="chrome"
          loading={sending()}
          accessibilityLabel={tr("tree.peerUpdate.start", { device: props.node.name, version: update()?.version ?? "" })}
          tooltip={phase() === "failed"
            ? tr("tree.peerUpdate.failed")
            : tr("tree.peerUpdate.start", { device: props.node.name, version: update()?.version ?? "" })}
          testID={`sidebar-device-update-${props.node.deviceId}`}
          onPress={() => void start()}
        />
      </If>
      <If when={phase() === "downloading" || restarting()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
          <Spinner size={space.sm} color={palette().chromeTextMuted} />
          <Text style={textStyle("micro", { color: palette().chromeTextMuted })}>{status()}</Text>
        </View>
      </If>
    </>
  );
}

function DeviceSection(props: { node: DeviceTreeNode; onNavigate?: () => void }) {
  const hovered = signal(false);
  const menuOpen = signal(false);
  const open = () => deviceExpanded(props.node);
  const offline = () => deviceException(props.node.state) === "offline";
  const canCreate = () => deviceCanCreateWorkspace(props.node).allowed;
  // A device badge elsewhere asked to see this device: unfold it.
  effect(() => {
    if (revealedDevice() !== props.node.deviceId) return;
    untracked(() => {
      deviceFold.update(all => ({ ...all, [props.node.deviceId]: true }));
      revealedDevice.set(null);
    });
  });
  const id = () => props.node.deviceId || "local";
  return (
    <View accessibilityLabel={`sidebar-device-${id()}`}>
      <SmoothDisclosure
        open={open}
        contentGap={layout.navItemGap}
        content={() => <WorkspaceList node={props.node} indent={0} single={false} onNavigate={props.onNavigate} />}
      >
        <TreeRow
        indent={0}
        testID={`sidebar-device-row-${id()}`}
        accessibilityLabel={`sidebar-device-toggle-${id()}`}
        expanded={open()}
        onHover={value => hovered.set(value)}
        contextMenuItems={() => deviceMenuItems(props.node)}
        onContextMenuOpenChange={value => menuOpen.set(value)}
        onPress={() => {
          const next = !open();
          if (!next) resetDeviceVisibleCounts(props.node.deviceId);
          deviceFold.update(all => ({ ...all, [props.node.deviceId]: next }));
        }}
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
            {/* TEMPORARY (dev diagnostics): comment out before release. */}
            <If when={!(hovered() || menuOpen())}>
              <DevRouteTag node={props.node} />
            </If>
            <If when={props.node.peerUpdate?.phase !== "restarting" && !(hovered() || menuOpen() || alwaysShowRowActions())}>
              <DeviceState node={props.node} />
            </If>
            <If when={hovered() || menuOpen() || alwaysShowRowActions()}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair }}>
                <If when={canCreate()}>
                  <IconButton
                    icon="folder-plus"
                    size={compactLayout() ? "sm" : "xs"}
                    surface="chrome"
                    tooltip={tr("nav.newWorkspace")}
                    accessibilityLabel={`sidebar-new-workspace-${id()}`}
                    onPress={() => void newWorkspaceOn(props.node)}
                  />
                </If>
                <RowMenuButton
                  items={() => deviceMenuItems(props.node)}
                  accessibilityLabel={`sidebar-device-actions-${id()}`}
                  tooltip={tr("tree.deviceActions")}
                  onOpenChange={value => menuOpen.set(value)}
                />
              </View>
            </If>
          </View>
        }
      >
        {/* A device reads as the heading of its workspaces: small caps-style caption, no glyph or indent. */}
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.chip }}>
          <Text
            style={{
              ...textStyle("caption", { uppercase: true, color: palette().chromeTextMuted }),
              fontWeight: "600",
              opacity: offline() ? 0.6 : 1,
              flexShrink: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {props.node.name}
          </Text>
          <DeviceUpdateControl node={props.node} />
          <If when={props.node.isClient}>
            <View
              testID={`sidebar-device-this-device-${id()}`}
              style={{
                paddingHorizontal: space.chip,
                paddingVertical: space.hair,
                borderRadius: radii.pill,
                borderCurve: "continuous",
                backgroundColor: palette().chromeTextMuted,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Text
                style={{
                  ...textStyle("micro", { color: palette().chromeBg }),
                  fontWeight: "500",
                  fontVariant: undefined,
                  numberOfLines: 1,
                }}
              >
                {tr("device.thisDevice")}
              </Text>
            </View>
          </If>
          {/* The fold state, shown while pointed at (a folded device always says so). */}
          <If when={hovered() || !open()}>
            <View style={rotatingChevronStyle(open())}>
              <Icon name="chevron-right" size={10} color={palette().chromeTextMuted} />
            </View>
          </If>
        </View>
        </TreeRow>
      </SmoothDisclosure>
    </View>
  );
}

function WorkspaceList(props: { node: DeviceTreeNode; indent: number; single: boolean; onNavigate?: () => void }) {
  // An older fleet digest omits assistantAvatar. Read those identities in one
  // catalog call per owner, including when an older entry forwards a peer.
  const device = computed(() => props.node.deviceId);
  const missingAvatars = computed(() => fleetActive() && props.node.workspaces
    .filter(workspace => workspace.kind === "assistant" && workspace.assistantAvatar == null)
    .map(workspace => workspace.workspaceId).join("\n"));
  const legacyCatalog = signal<{
    connection: ReturnType<typeof backendConnection>;
    deviceId: string;
    avatars: ReadonlyMap<string, string>;
  } | null>(null);
  const legacyRevision = signal(0);
  const localWrite = computed(() => assistantAvatarWritten()?.deviceId === device() ? assistantAvatarWritten() : null);
  let readTicket = 0;
  cleanup(() => { readTicket += 1; });
  cleanup(listenEvent("workspace-identity-changed", (_payload, meta) => {
    if (missingAvatars() && meta.origin === device()) legacyRevision.update(revision => revision + 1);
  }));
  effect(() => {
    const connection = backendConnection();
    const target = device();
    const ticket = ++readTicket;
    if (!target || !missingAvatars()) return;
    void localWrite();
    void legacyRevision();
    untracked(() => {
      void invokeRawCommand<WorkspaceRecord[]>("get_assistant_workspaces", {}, { target }).then(records => {
        if (ticket !== readTicket || connection !== backendConnection()) return;
        legacyCatalog.set({
          connection,
          deviceId: target,
          avatars: new Map(records.map(record => [record.id, record.identity?.avatar ?? ""])),
        });
      }).catch(() => undefined);
    });
  });
  const legacyAvatar = (workspaceId: string) => {
    const catalog = legacyCatalog();
    return catalog?.deviceId === device() && catalog.connection === backendConnection()
      ? catalog.avatars.get(workspaceId)
      : undefined;
  };
  return (
    <View style={{ gap: layout.navItemGap }}>
      <Each of={props.node.workspaces} key={workspace => workspace.workspaceId}>
        {workspace => (
          <WorkspaceBranch
            node={props.node}
            workspace={workspace()}
            avatar={workspace().assistantAvatar ?? legacyAvatar(workspace().workspaceId)}
            indent={props.indent}
            onNavigate={props.onNavigate}
          />
        )}
      </Each>
      <RecentlyClosed node={props.node} indent={props.indent} />
      {/* An expanded empty device that can create workspaces offers a direct New workspace row. */}
      <If when={props.node.workspaces.length === 0 && (props.single || props.node.isClient || deviceCanCreateWorkspace(props.node).allowed)}>
        <QuietRow
          indent={props.indent}
          icon="folder-plus"
          label={tr("nav.newWorkspace")}
          accessibilityLabel={`sidebar-empty-new-workspace-${props.node.deviceId || "local"}`}
          onPress={() => void newWorkspaceOn(props.node)}
        />
      </If>
    </View>
  );
}

const recentlyClosedOpen = signal(false);

function recentLabel(record: { name?: string; rootPath?: string }): string {
  if (record.name) return record.name;
  const parts = (record.rootPath ?? "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? record.rootPath ?? "";
}

/**
 * The workspaces this backend closed recently: a folded "Recently closed (n)"
 * row under the device whose workspace list is loaded here (the only backend,
 * or the device context). A row reopens its workspace; its ⋯ removes it from
 * the list.
 */
function RecentlyClosed(props: { node: DeviceTreeNode; indent: number }) {
  const rows = () => {
    if (fleetActive() && props.node.deviceId !== deviceContext()) return [];
    const open = new Set(props.node.workspaces.map(workspace => workspace.workspaceId));
    return recentWorkspaces().filter(record => !open.has(record.id));
  };
  return (
    <If when={rows().length > 0}>
      <View>
        <SmoothDisclosure
          open={recentlyClosedOpen}
          contentGap={layout.navItemGap}
          content={() => (
            <View style={{ gap: layout.navItemGap }}>
              <Each of={rows()} key={record => record.id}>
                {record => {
                  const hovered = signal(false);
                  const menuOpen = signal(false);
                  return (
                    <TreeRow
                      indent={props.indent + INDENT}
                      testID={`recent-workspace-${record().id}`}
                      accessibilityLabel={`recent-workspace-reopen-${record().id}`}
                      disabledReason={record().directoryUnavailable ? tr("workspace.directoryUnavailable") : undefined}
                      onHover={value => hovered.set(value)}
                      onPress={() => void openRecentWorkspace(record())}
                      leading={
                        <WorkspaceRowIcon
                          workspaceId={record().id}
                          name={workspaceGlyphIcon(record().iconGlyph, defaultWorkspaceIcon(record(), false))}
                          assistant={isAssistantWorkspace(record())}
                          avatar={record().identity?.avatar}
                        />
                      }
                      trailing={
                        <HoverActions visible={record().directoryUnavailable || hovered() || menuOpen() || touchFirst}>
                          <RowMenuButton
                            items={() => {
                              const remove: DropdownMenuItem = {
                                id: `recent-workspace-remove-${record().id}`,
                                label: tr("allSessions.removeRecent"),
                                icon: "close",
                                accessibilityLabel: `recent-workspace-remove-${record().id}`,
                                onSelect: () => {
                                  const name = recentLabel(record());
                                  void forgetRecentWorkspace(record().id).then(() =>
                                    pushToast(tr("allSessions.recentRemoved", { name }), "info"),
                                  );
                                },
                              };
                              if (record().directoryUnavailable) return [remove];
                              return [
                                {
                                  id: `recent-workspace-open-${record().id}`,
                                  label: tr("allSessions.reopen"),
                                  icon: "folder-open",
                                  onSelect: () => void openRecentWorkspace(record()),
                                },
                                remove,
                              ];
                            }}
                            accessibilityLabel={`recent-workspace-actions-${record().id}`}
                            tooltip={tr("workspace.actions")}
                            onOpenChange={value => menuOpen.set(value)}
                          />
                        </HoverActions>
                      }
                    >
                      <RowLabel text={recentLabel(record())} weight="400" muted />
                    </TreeRow>
                  );
                }}
              </Each>
            </View>
          )}
        >
          <TreeRow
            indent={props.indent}
            accessibilityLabel="sidebar-recently-closed"
            expanded={recentlyClosedOpen()}
            onPress={() => recentlyClosedOpen.update(open => !open)}
            leading={
              <View style={rotatingChevronStyle(recentlyClosedOpen())}>
                <Icon name="chevron-right" size={12} color={palette().chromeTextMuted} />
              </View>
            }
          >
            <Text style={{ ...textStyle("caption", { color: palette().chromeTextMuted }), flex: 1, minWidth: 0, numberOfLines: 1 }}>
              {tr("allSessions.recentlyClosed", { count: rows().length })}
            </Text>
          </TreeRow>
        </SmoothDisclosure>
      </View>
    </If>
  );
}

/** The section title over a single device's tree ("Workspaces"); several devices head their own lists. */
function SectionHeader(props: {
  label: string;
  action?: JSX.Element;
  /** Right-click opens these at the cursor (the header's ⋯ menu). */
  contextMenuItems?: () => ReadonlyArray<DropdownMenuItem>;
}) {
  const contextAt = signal<Point | null>(null);
  const contextTrigger = createContextMenuTrigger(pos => contextAt.set(pos));
  return (
    <>
      <NavigationHeading label={props.label} actions={props.action}
        onContextMenu={props.contextMenuItems ? contextTrigger.onContextMenu : undefined}
        onLongPress={props.contextMenuItems ? contextTrigger.onLongPress : undefined} />
      <ContextMenuOverlay
        open={Boolean(props.contextMenuItems && contextAt())}
        position={contextAt()}
        items={props.contextMenuItems?.() ?? []}
        onClose={() => contextAt.set(null)}
      />
    </>
  );
}

/**
 * The account's online runtime devices → workspaces → sessions. With one
 * visible device its workspaces sit directly under a "Workspaces" header; with
 * several, each device's name (upper case, no glyph) heads its workspaces at
 * the same indent, folds them, and carries its own new-workspace action and ⋯.
 */
export function DeviceSidebarTree(props: { onNavigate?: () => void }): JSX.Element {
  return <UiTheme.Provider value={componentChromeAppearance()}>
    <SidebarTree onNavigate={props.onNavigate} />
  </UiTheme.Provider>;
}

function SidebarTree(props: { onNavigate?: () => void }): JSX.Element {
  const nodes = deviceTree;
  const single = () => nodes().length <= 1;
  return (
    <View accessibilityLabel="sidebar-device-tree" style={{ gap: layout.navItemGap }}>
      <If
        when={single()}
        else={
          <>
            {/* No "Devices" title: each device row heads its own workspaces, a gap apart. */}
            <View style={{ gap: space.md }}>
              <Each of={nodes()} key={node => node.deviceId || "local"}>
                {node => <DeviceSection node={node()} onNavigate={props.onNavigate} />}
              </Each>
            </View>
          </>
        }
      >
        <SectionHeader
          label={tr("tree.workspaces")}
          contextMenuItems={nodes()[0] ? () => deviceMenuItems(nodes()[0]!) : undefined}
          action={
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair }}>
              <IconButton
                icon="folder-plus"
                size={compactLayout() ? "sm" : "xs"}
                surface="chrome"
                tooltip={tr("nav.newWorkspace")}
                accessibilityLabel="sidebar-new-workspace"
                onPress={() => {
                  const node = nodes()[0];
                  if (node) void newWorkspaceOn(node);
                }}
              />
              {/* The one device has no row of its own: its menu (terminal, SSH, settings) sits here. */}
              <If when={nodes()[0]}>
                {node => (
                  <RowMenuButton
                    items={() => deviceMenuItems(node())}
                    accessibilityLabel={`sidebar-device-actions-${node().deviceId || "local"}`}
                    tooltip={tr("tree.deviceActions")}
                    onOpenChange={() => {}}
                  />
                )}
              </If>
            </View>
          }
        />
        <If when={!fleetActive() && workspaceNavigatorOutdated()}>
          <Text style={{ ...textStyle("caption", { color: palette().chromeTextMuted }), paddingHorizontal: space.sm }}>
            {tr("viewModels.workspaceNavigatorOutdated")}
          </Text>
        </If>
        <If when={nodes()[0]}>{node => <WorkspaceList node={node()} indent={0} single={true} onNavigate={props.onNavigate} />}</If>
      </If>
    </View>
  );
}

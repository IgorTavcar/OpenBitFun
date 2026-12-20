import { Animated, cleanup, computed, createAnimatedValue, effect, Scroll, signal, Text, untracked, View, safeArea, windowSize, type AnimatedNode, type CompositeAnimation, type InputRef, type ScrollRef, type ViewRef, type ViewStyle } from "nsh";
import { Dialog } from "nsh/base";
import { formatPlural } from "../format";
import { designTokens } from "../generated/designTokens";
import {
  clearClosedSearch, closeGlobalSearch, effectiveSearchScope, refreshGlobalSearch, searchActionPrefix, searchBusy, searchItems,
  searchNotice, searchOrigin, searchQuery, searchText, searchWorkspaceItems, setSearchQuery, setSearchScope,
  type SearchItem, type SearchScope,
} from "../globalSearchStore";
import { localizeHostError, tr, type MessageKey } from "../i18n";
import { WorkspaceIndexStatus } from "./WorkspaceIndexStatus";
import { activeWorkspace, activeWorkspaceId, deviceContext } from "../state";
import { compactLayout, componentAppearance, controlHeight, designControlColors, layout, palette, space, textStyle, uiFontWeight } from "../theme";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { ScrollArea } from "../../../../design-system/packages/nsh-ui/src/content";
import { SearchResultRow } from "../../../../design-system/packages/nsh-ui/src/selection";
import { cardFrameStyle } from "../../../../design-system/packages/nsh-ui/src/surfaces";
import type { IconName } from "./icons";
import {
  MOTION_DURATION,
  MOTION_LINEAR,
  REDUCED_MOTION_FADE_MS,
  isHeadlessMotionSync,
  motionDuration,
  motionReduced,
  Spinner,
  desktopWheelLineHeight,
} from "./motion";
import { FloatingNotice, registerEscapeDismiss, ToastHost } from "./overlays";
import { Button, IconButton, KbdHint, SearchField } from "./primitives";
import { TabGroup } from "./TabGroup";
import { bindPickerNavigation } from "./pickerNavigation";
import { Toolbar } from "./Toolbar";

const metrics = designTokens.metrics.searchDialog;
const groups = [
  { kind: "command", title: "search.commands", icon: "command" },
  { kind: "capability", title: "search.features", icon: "sparkles" },
  { kind: "setting", title: "search.settings", icon: "settings" },
  { kind: "session", title: "search.sessions", icon: "message-circle" },
  { kind: "message", title: "search.messages", icon: "message-circle" },
  { kind: "file", title: "search.files", icon: "file-text" },
  { kind: "workspace", title: "search.workspaces", icon: "folder" },
  { kind: "assistant", title: "search.assistants", icon: "agent" },
] as const satisfies ReadonlyArray<{ kind: SearchItem["kind"]; title: MessageKey; icon: IconName }>;
const scopes = [["all", "search.scopeAll"], ["actions", "search.scopeActions"], ["content", "search.scopeContent"]] as const;
const frequentCommands = [
  "command:new-session", "command:browser", "command:terminal",
  "command:open-project", "command:new-project", "command:files",
] as const;
type EntityKind = "workspace" | "assistant";
/** How many workspaces or assistants the overview lists before "show all". */
const PREVIEW_ROWS = 3;
/** Rows keep their own inner padding, so the list sits this far in to line icons up with the field's. */
const ROW_PAD = space.md;

const summary = (count: number) => formatPlural(count, "format.resultOne", "format.resultOther");

export function GlobalSearchPanel(props: {
  open?: () => boolean;
  commands: (query: string) => SearchItem[];
  settings: (query: string) => SearchItem[];
  capabilities: (query: string, commands: readonly SearchItem[]) => SearchItem[];
  activate: (item: SearchItem) => void;
  icon: (item: SearchItem, fallback: IconName) => IconName;
  shortcut: string;
}) {
  const isOpen = () => (props.open ? props.open() : true);
  const present = signal(untracked(isOpen));
  const progress = createAnimatedValue(untracked(isOpen) ? 1 : 0);
  let activeAnim: CompositeAnimation | null = null;

  let pointerDismiss = false;
  const dismissByPointer = () => {
    pointerDismiss = true;
    closeGlobalSearch();
  };
  cleanup(() => activeAnim?.stop());

  effect(() => {
    const opening = isOpen();
    if (!opening && !untracked(present)) return;
    const keyboard = untracked(searchOrigin).trigger === "keyboard";
    activeAnim?.stop();
    activeAnim = null;

    // Shortcuts, Escape and navigation must hand focus to the destination immediately.
    if (keyboard || isHeadlessMotionSync() || (!opening && !pointerDismiss)) {
      progress.set(opening ? 1 : 0);
      present.set(opening);
      pointerDismiss = false;
      return;
    }
    if (opening) {
      pointerDismiss = false;
      present.set(true);
    }
    const animation = Animated.timing(progress, {
      toValue: opening ? 1 : 0,
      duration: motionReduced() ? REDUCED_MOTION_FADE_MS
        : opening ? motionDuration(MOTION_DURATION.base, { desktopMs: MOTION_DURATION.menuIn })
        : MOTION_DURATION.menuOut,
      easing: MOTION_LINEAR,
    });
    activeAnim = animation;
    void animation.start(({ finished }) => {
      if (activeAnim !== animation) return;
      activeAnim = null;
      if (finished && !opening && !isOpen()) present.set(false);
    });
  });

  const panelTransform = (): ViewStyle["transform"] | undefined => {
    const origin = searchOrigin();
    if (motionReduced() || origin.trigger === "keyboard") return undefined;
    const win = windowSize();
    const rect = origin.rect;
    // Start a short distance toward the trigger, without sweeping the field
    // across the user's typing position or moving icons separately from text.
    const dx = rect && !compactLayout() ? Math.max(-24, Math.min(24,
      (rect.x + rect.width / 2 - win.width / 2) * 0.08)) : 0;
    const top = Math.max(0, (win.height - metrics.height) / 2);
    const dy = rect ? Math.max(-16, Math.min(16, (rect.y - top) * 0.16)) : -space.sm;
    return [
      { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [dx, 0] }) },
      { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [dy, 0] }) },
      { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.97, 1] }) },
    ];
  };

  return (
    <If when={present()}>
      <UiTheme.Provider value={componentAppearance()}>
        <GlobalSearchDialogContent
          {...props}
          open={isOpen}
          opacity={progress}
          panelTransform={panelTransform}
          dismissByPointer={dismissByPointer}
        />
      </UiTheme.Provider>
    </If>
  );
}

function GlobalSearchDialogContent(props: {
  open: () => boolean;
  commands: (query: string) => SearchItem[];
  settings: (query: string) => SearchItem[];
  capabilities: (query: string, commands: readonly SearchItem[]) => SearchItem[];
  activate: (item: SearchItem) => void;
  icon: (item: SearchItem, fallback: IconName) => IconName;
  shortcut: string;
  opacity: AnimatedNode;
  panelTransform: () => ViewStyle["transform"] | undefined;
  dismissByPointer: () => void;
}) {
  const selected = signal<string | null>(null);
  const selectedNode = signal<ViewRef | null>(null);
  const detail = signal<EntityKind | null>(null);
  const inputFocused = signal(false);
  const composing = signal(false);
  const width = signal<number>(metrics.width - 2 * (metrics.padding - ROW_PAD));
  const itemRefs = new Map<string, ViewRef>();
  let input: InputRef | null = null;
  let scroll: ScrollRef | null = null;
  let lastBack = -Infinity;
  let context = [deviceContext(), activeWorkspaceId()];

  // Host results stream in independently. Neither those arrivals nor drilling into
  // a group should search the command, settings and workspace catalogs again.
  const localItems = computed(() => {
    const query = searchText();
    const scope = effectiveSearchScope();
    const overview = scope === "all" && !query;
    const commands = scope === "content" ? [] : props.commands(query);
    return [
      ...(overview ? frequentCommands.flatMap(id => commands.filter(item => item.id === id)) : commands),
      ...(scope === "content" ? [] : props.capabilities(query, commands)),
      ...(scope === "all" && !searchActionPrefix() ? [...props.settings(query), ...searchWorkspaceItems(query)] : []),
    ];
  });
  const views = computed(() => {
    const scope = effectiveSearchScope();
    const overview = scope === "all" && !searchText();
    const drilldown = detail();
    const byKind = new Map<SearchItem["kind"], SearchItem[]>();
    const add = (item: SearchItem) => {
      const rows = byKind.get(item.kind);
      if (rows) rows.push(item);
      else byKind.set(item.kind, [item]);
    };
    localItems().forEach(add);
    if (scope !== "actions") searchItems().forEach(add);
    return groups.flatMap(group => {
      if (drilldown && group.kind !== drilldown) return [];
      const rows = byKind.get(group.kind) ?? [];
      if (!rows.length) return [];
      const entity = group.kind === "workspace" || group.kind === "assistant";
      const preview = entity && overview && !drilldown;
      // Only the overview's frequent actions sit in a grid; every other group is a list.
      return [{ ...group, rows: preview ? rows.slice(0, PREVIEW_ROWS) : rows, total: rows.length,
        preview, grid: overview && group.kind === "command" }];
    });
  });
  const results = computed(() => views().flatMap(group => group.rows));
  const columns = () => width() < 420 ? 1 : width() < 560 ? 2 : 3;
  const highlight = (item: SearchItem | undefined, reveal = false) => {
    const node = item ? itemRefs.get(item.id) ?? null : null;
    selected.set(item?.id ?? null);
    selectedNode.set(node);
    if (reveal && node) {
      // Let the first header and last inset scroll into view, beyond the edge fade.
      const rows = results();
      const boundary = item === rows[0] || item === rows.at(-1);
      node.reveal({ vertical: boundary ? "center" : "nearest", animated: false });
    }
  };

  const reset = (group: EntityKind | null = null) => {
    detail.set(group);
    highlight(undefined);
    scroll?.scrollTo({ y: 0, animated: false });
  };
  effect(() => {
    const next = [deviceContext(), activeWorkspaceId()];
    if (next[0] === context[0] && next[1] === context[1]) return;
    context = next;
    untracked(() => { reset(); refreshGlobalSearch(); });
  });

  const dismiss = () => {
    if (composing()) return;
    if (detail()) {
      lastBack = Date.now();
      reset();
      input?.focus();
    } else if (Date.now() - lastBack > 150) {
      closeGlobalSearch();
    }
  };
  cleanup(() => {
    clearClosedSearch();
    inputFocused.set(false);
    composing.set(false);
  });
  let wasOpen = untracked(props.open);
  effect(() => {
    const open = props.open();
    if (open && !wasOpen) {
      // A shortcut during the pointer exit reuses this input. Mount-time
      // autoFocus will not run again, and the old group can still be selected.
      lastBack = -Infinity;
      untracked(() => {
        reset();
        input?.focus();
      });
    }
    wasOpen = open;
    if (open) return registerEscapeDismiss(dismiss);
  });

  const move = (key: string) => {
    const rows = results();
    const current = selected();
    const at = rows.findIndex(item => item.id === current);
    switch (key) {
      case "down": highlight(rows[Math.min(rows.length - 1, at + 1)], true); break;
      case "up": highlight(rows[Math.max(0, at - 1)], true); break;
      case "home": highlight(rows[0], true); break;
      case "end": highlight(rows.at(-1), true); break;
    }
  };
  const navigate = ({ keystroke }: { keystroke: string }) => move(keystroke);
  bindPickerNavigation(inputFocused, composing, () => results().length > 0,
    { up: navigate, down: navigate, home: navigate, end: navigate });
  const submit = () => {
    if (composing()) return;
    const rows = results();
    // An earlier hit can disappear when a higher-priority workspace replies.
    // Never turn Enter on a vanished selection into an unrelated first action.
    const current = selected();
    const item = current === null ? rows[0] : rows.find(entry => entry.id === current);
    if (item) props.activate(item);
  };
  const edit = (query: string) => { setSearchQuery(query); reset(); };
  const chooseScope = (next: SearchScope) => { setSearchScope(next); reset(); };
  const emptyLabel = () => effectiveSearchScope() === "content" && searchText().length < 2
    ? tr("search.typeForContent") : tr("search.noMatches");
  const touchBox = () => compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined;
  const horizontalInset = () => compactLayout() ? space.md : metrics.padding;
  // Rows pad themselves, so the list's own inset is what lines their icons up with the field's.
  const listInset = () => Math.max(0, horizontalInset() - ROW_PAD);

  return (
    <Dialog
      open={true}
      animation="none"
      accessibilityLabel={tr("nav.search")}
      closeOnBackdropPress={false}
      closeOnEscape={false}
      closeOnSwipe={false}
      onCancel={dismiss}
      backdropTestID="global-search-backdrop"
      backdropStyle={{
        position: "absolute",
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        opacity: props.opacity,
        backgroundColor: palette().scrimBg,
        backdropFilter: "blur(16px)",
        pointerEvents: "none",
      }}
      style={{
        position: "absolute", left: 0, top: 0, right: 0, bottom: 0, alignItems: "center",
        justifyContent: "center", padding: compactLayout() ? space.md : metrics.viewportGutter,
        paddingBottom: (compactLayout() ? space.md : metrics.viewportGutter) + safeArea().bottom,
        pointerEvents: props.open() ? "box-none" : "none",
      }}
    >
      <View focusable={false} onPress={props.open() ? props.dismissByPointer : undefined}
        style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, pointerEvents: props.open() ? "auto" : "none" }} />
      <View role="dialog" accessibilityLabel="global-search-dialog" accessibilityElementsHidden={!props.open()} style={{
        width: "100%", maxWidth: metrics.width, height: metrics.height, maxHeight: "100%",
        ...cardFrameStyle({ radius: metrics.radius }), minHeight: 0, flexShrink: 1, overflow: "hidden",
        backgroundColor: palette().surfaceElevated, boxShadow: palette().shadowOverlay,
        opacity: props.opacity,
        transform: props.panelTransform(),
        pointerEvents: props.open() ? "auto" : "none",
      }}>
        <Toolbar size="md" style={{ paddingLeft: horizontalInset(), paddingRight: horizontalInset(), backgroundColor: "transparent" }}
          leading={<SearchField variant="embedded" autoFocus
            inputRef={node => { input = node; }}
            value={searchQuery()} placeholder={tr(compactLayout() ? "nav.search" : "search.placeholder")}
            accessibilityLabel="global-search-input" accessibilityExpanded={true}
            accessibilityActiveDescendant={selectedNode()}
            onChange={edit} onSubmit={submit}
            onFocus={() => inputFocused.set(true)}
            onBlur={() => { inputFocused.set(false); composing.set(false); }}
            onCompositionChange={composing.set}
            onClear={() => { edit(""); input?.focus(); }} clearTestID="global-search-clear"
            clearVariant="text" clearLabel={tr("common.clear")}
            trailing={<If when={searchBusy()}><Spinner size={13} color={palette().accent} /></If>}
            style={{ flex: 1 }} />}
          trailing={
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <If when={!compactLayout() && searchQuery().length === 0}><KbdHint keys={props.shortcut} /></If>
              <IconButton icon="close" size="sm" style={touchBox()} accessibilityLabel="global-search-close"
                tooltip={tr("common.closeEsc")} onPress={props.dismissByPointer} />
            </View>
          } />
        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal scrollbar={false} style={{ flexShrink: 0 }} contentStyle={{
          paddingHorizontal: horizontalInset(), paddingTop: space.sm, paddingBottom: space.sm,
        }}>
          <TabGroup size="sm" value={effectiveSearchScope()} onChange={chooseScope}
            items={scopes.map(([value, label]) => ({ value, label: tr(label),
              disabled: searchActionPrefix() && value !== "actions", testID: `global-search-scope-${value}` }))} />
        </Scroll>
        <ScrollArea smoothWheel scrollRef={node => { scroll = node; }} role="listbox" scrollbarVisibility="auto"
          edgeFade edgeColor={palette().surfaceElevated}
          style={{ flex: 1, minHeight: 0 }}
          contentStyle={{ paddingHorizontal: listInset(), paddingTop: space.xs, paddingBottom: space.lg, gap: space.md }}>
          <If when={searchNotice()}>
            {notice => <FloatingNotice tone="warning" message={localizeHostError(notice())} />}
          </If>
          <If when={results().length === 0 && !searchBusy()}>
            <Text style={{ ...textStyle("caption"), textAlign: "center", padding: space.lg }}>{emptyLabel()}</Text>
          </If>
          <View onLayout={event => { if (event.bounds.size.width > 0) width.set(event.bounds.size.width); }}
            style={{ flexDirection: "column", gap: space.md }}>
            <Each of={views()} key={group => group.kind}>
              {group => {
                const count = () => group().grid ? columns() : 1;
                const itemWidth = () => (width() - (count() - 1) * space.xs) / count();
                const title = () => tr(group().kind === "command" && !searchText()
                  && effectiveSearchScope() === "all" ? "search.frequentActions" : group().title);
                return <View style={{ gap: space.xs }}>
                  {/* A group heading is a quiet label; the drilled-in page puts its way back in front of it. */}
                  <View style={{ flexDirection: "row", minHeight: controlHeight.xs, alignItems: "center",
                    gap: space.xs, paddingLeft: detail() ? 0 : ROW_PAD }}>
                    <If when={detail()}>
                      <IconButton icon="chevron-left" size="sm" style={touchBox()} tooltip={tr("search.groupBack")}
                        accessibilityLabel="global-search-group-back" onPress={() => { reset(); input?.focus(); }} />
                    </If>
                    <Text style={{ ...textStyle("caption", { color: palette().textMuted }), fontWeight: uiFontWeight("600"), flex: 1 }}>
                      {title()}
                    </Text>
                    <If when={group().kind === "file"}>
                      <WorkspaceIndexStatus workspace={activeWorkspace()} deviceId={deviceContext()} />
                    </If>
                    <If when={detail()}>
                      <Text style={{ ...textStyle("caption", { color: palette().textMuted, tabular: true }), paddingRight: ROW_PAD }}>
                        {summary(group().total)}
                      </Text>
                    </If>
                    <If when={group().preview && group().total > group().rows.length}>
                      <Button variant="ghost" size="xs" trailingIcon="chevron-right"
                        style={{ flexShrink: 0, minHeight: compactLayout() ? layout.touchTarget : controlHeight.xs }}
                        label={tr("search.showAll", { count: group().total })}
                        accessibilityLabel={`global-search-show-all-${group().kind}`}
                        onPress={() => { reset(group().kind as EntityKind); input?.focus(); }} />
                    </If>
                  </View>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: group().grid ? space.xs : 0 }}>
                    <Each of={group().rows} key={item => item.id}>
                      {item => <View style={{ width: itemWidth(), minWidth: 0 }}>
                        <SearchResultRow label={item().label} icon={props.icon(item(), group().icon)}
                          description={group().grid ? undefined : item().detail}
                          selectionColor={designControlColors()?.rowSelection ?? palette().panelHover}
                          stacked={group().kind === "message" || Boolean(item().controlDestination)}
                          selected={selected() === item().id}
                          testID={`global-search-item-${item().id}`}
                          onHover={() => { if (selected() !== item().id) highlight(item()); }}
                          onPress={() => props.activate(item())}
                          viewRef={node => {
                            if (node) itemRefs.set(item().id, node);
                            else itemRefs.delete(item().id);
                            if (selected() === item().id) selectedNode.set(node);
                          }} />
                      </View>}
                    </Each>
                  </View>
                </View>;
              }}
            </Each>
          </View>
        </ScrollArea>
        <If when={!compactLayout()}>
          <View style={{ flexDirection: "row", flexShrink: 0, alignItems: "center", justifyContent: "space-between",
            borderTopWidth: 1, borderColor: palette().borderSubtle, paddingHorizontal: horizontalInset(), paddingVertical: space.xs }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <KbdHint keys="↑↓" /><Text style={textStyle("caption")}>{tr("search.hintNavigate")}</Text>
              <KbdHint keys="↵" /><Text style={textStyle("caption")}>{tr("search.hintOpen")}</Text>
              <KbdHint keys="Esc" /><Text style={textStyle("caption")}>{tr("search.hintClose")}</Text>
            </View>
            <Text style={textStyle("caption", { tabular: true })}>{summary(results().length)}</Text>
          </View>
        </If>
      </View>
      <ToastHost inOverlay />
    </Dialog>
  );
}

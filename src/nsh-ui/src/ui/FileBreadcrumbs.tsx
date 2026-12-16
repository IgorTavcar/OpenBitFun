import { cleanup, computed, effect, signal, Text, View, type ViewRef } from "nsh";
import { Command } from "nsh/base";
import { getDirectoryChildren, type WorkspaceEntry } from "../api";
import { localizeHostError, tr } from "../i18n";
import { basenameOfPath, dirnameOfPath, isPathAtOrUnder } from "../shared/workspaceUtils";
import { compactLayout, layout, palette, radii, space, textStyle, touchSlop, uiFontWeight } from "../theme";
import { Icon } from "./icons";
import { ListRowContent, menuSurfaceStyle, popoverWidth, registerEscapeDismiss } from "./overlays";
import { PopupOverlay, PopupPresence, usePopupOpen } from "./popupPresence";
import { focusRingStyle, IconButton, TooltipBubble } from "./primitives";

function pathSegments(path: string, root: string, remote: boolean) {
  const segments: Array<{ path: string; label: string }> = [];
  // Keep prefixes from the actual file path, including drive roots, UNC shares
  // and literal backslashes in POSIX remote names.
  let start = 0;
  if (isPathAtOrUnder(path, root, remote)) {
    const rootWithoutSeparator = root.replace(remote ? /\/+$/ : /[\\/]+$/, "");
    const driveRoot = !remote && /^[A-Za-z]:$/.test(rootWithoutSeparator);
    const prefix = path.slice(0, driveRoot ? 3 : rootWithoutSeparator.length || 1);
    segments.push({ path: prefix, label: basenameOfPath(prefix, remote) || prefix });
    start = prefix.length;
  }
  for (const part of path.slice(start).matchAll(remote ? /[^/]+/g : /[^\\/]+/g)) {
    segments.push({ label: part[0], path: path.slice(0, start + part.index + part[0].length) });
  }
  return segments;
}

const separatorWidth = 12;
const betweenButtons = separatorWidth + 2 * space.xs;
const overflowWidth = 24;

/** Keep the filename, then fit the root and the nearest ancestors around the fold. */
function fitPath(widths: number[], available: number) {
  const last = widths.length - 1;
  const fullWidth = widths.reduce((sum, width) => sum + width, last * betweenButtons);
  if (last < 1 || fullWidth <= available) return { from: 0, to: 0 };
  let remaining = available - widths[last] - overflowWidth - betweenButtons;
  const keepRoot = last > 1 && widths[0] + betweenButtons <= remaining;
  if (keepRoot) remaining -= widths[0] + betweenButtons;
  const from = keepRoot ? 1 : 0;
  let to = last;
  while (to > from + 1 && widths[to - 1] + betweenButtons <= remaining) {
    to -= 1;
    remaining -= widths[to] + betweenButtons;
  }
  return { from, to };
}

type Entry = Pick<WorkspaceEntry, "name" | "path" | "isDirectory">;
type Page = { directory: string | null; entries: readonly Entry[]; message?: string };

export function FileBreadcrumbs(props: {
  path: string;
  root: string;
  remote: boolean;
  workspaceId: string | null;
  onOpen: (path: string) => void;
}) {
  const available = signal(0);
  const segments = computed(() => pathSegments(props.path, props.root, props.remote)
    .map(segment => ({ ...segment, width: signal(0) })));
  const fold = computed(() => fitPath(segments().map(s => s.width() + space.xs * 2), available()));
  const overflow = { path: "", label: "…" };
  const visible = computed(() => {
    const { from, to } = fold();
    const all = segments();
    return to > from ? [...all.slice(0, from), overflow, ...all.slice(to)] : all;
  });
  const anchor = signal<ViewRef | null>(null);
  const page = signal<Page | null>(null);
  const close = () => page.set(null);
  const dismiss = () => { close(); anchor()?.focus(); };
  cleanup(close);

  async function browse(directory: string) {
    if (!props.workspaceId) return;
    const loading: Page = { directory, entries: [], message: tr("common.loading") };
    page.set(loading);
    try {
      const entries = await getDirectoryChildren(props.workspaceId, directory);
      if (page() === loading) page.set({ directory, entries });
    } catch (error) {
      if (page() === loading) page.set({ directory, entries: [], message: localizeHostError(error) });
    }
  }

  function show(path: string, trigger: ViewRef) {
    if (page() && anchor() === trigger) { dismiss(); return; }
    anchor.set(trigger);
    if (path) {
      void browse(path === props.path ? dirnameOfPath(path, props.remote) || props.root : path);
    } else {
      const { from, to } = fold();
      page.set({ directory: null, entries: segments().slice(from, to)
        .map(s => ({ name: s.label, path: s.path, isDirectory: true })) });
    }
  }

  const labelStyle = (path: string) => ({
    ...textStyle("caption", { color: path === props.path ? palette().text : palette().textMuted }),
    fontWeight: uiFontWeight(path === props.path ? "600" as const : "400"),
    numberOfLines: 1,
  });

  return <View onLayout={e => available.set(e.bounds.size.width)}
    style={{ flexGrow: 1, flexShrink: 1, flexBasis: 120, minWidth: 0,
      flexDirection: "row", alignItems: "center", gap: space.xs, overflow: "hidden" }}>
    {/* Measure just the labels at their intrinsic widths, even while folded.
        Font and pane resizes then use the same geometry as the visible buttons. */}
    <View accessibilityElementsHidden={true} importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", left: 0, top: 0, flexDirection: "row", opacity: 0, pointerEvents: "none" }}>
      <Each of={segments()}>{s =>
        <Text onLayout={e => s().width.set(e.bounds.size.width)}
          style={{ ...labelStyle(s().path), flexShrink: 0 }}>{s().label}</Text>}
      </Each>
    </View>
    <Each of={visible()} key={s => s.path}>{(s, index) => {
      let button: ViewRef | undefined;
      cleanup(() => { if (anchor() === button) close(); });
      return <>
        <If when={index() > 0}><Icon name="chevron-right" size={separatorWidth} color={palette().textMuted} /></If>
        <View role="button" ref={node => { button = node; }} disabled={!props.workspaceId}
          testID={s().path ? `file-crumb-${s().path}` : "file-crumb-overflow"}
          accessibilityLabel={s().path ? s().label : tr("files.hiddenFolders")}
          accessibilityState={{ expanded: Boolean(page() && anchor() === button) }}
          hitSlop={touchSlop(24)}
          tooltip={compactLayout() ? undefined : <TooltipBubble text={s().path || tr("files.hiddenFolders")} />}
          onPress={() => { if (button) show(s().path, button); }}
          style={{ minWidth: 0, flexShrink: s().path === props.path ? 1 : 0,
            width: s().path ? undefined : overflowWidth, alignItems: "center",
            paddingHorizontal: space.xs, paddingVertical: space.hair, borderRadius: radii.xs,
            backgroundColor: s().path === props.path ? palette().surfaceSubtle : "transparent",
            cursor: "pointer", userSelect: "none" }}
          hoverStyle={{ backgroundColor: palette().panelHover }} focusVisibleStyle={focusRingStyle()}>
          <Text style={{ ...labelStyle(s().path), maxWidth: "100%", textOverflow: "ellipsis-middle" }}>{s().label}</Text>
        </View>
      </>;
    }}</Each>
    <PopupPresence when={page()}>{current => {
      const open = usePopupOpen();
      effect(() => open() ? registerEscapeDismiss(dismiss) : undefined);
      const parent = () => {
        const directory = current().directory;
        if (!directory) return "";
        const path = dirnameOfPath(directory, props.remote);
        return path !== directory && isPathAtOrUnder(path, props.root, props.remote) ? path : "";
      };
      const entries = computed(() => new Map(current().entries.map(entry => [entry.path, entry])));
      const items = computed(() => current().entries.map(entry => ({
        id: entry.path, label: entry.name, checked: entry.path === props.path,
      })));
      const rowHeight = () => compactLayout() ? layout.touchTarget : 30;
      const title = () => current().directory || tr("files.hiddenFolders");
      return <PopupOverlay anchor={anchor()} placement="bottom" align="start" offset={space.xs} margin={space.sm}
        onPressOutside={close} onCancel={dismiss}>
        <View style={{ ...menuSurfaceStyle(), ...popoverWidth(), width: 288, padding: space.xs }}>
          <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.xs, minHeight: 28 }}>
            <If when={parent()}>{path =>
              <IconButton icon="arrow-up" size="xs" tooltip={tr("ssh.parentDirectory")} accessibilityLabel={tr("ssh.parentDirectory")} onPress={() => void browse(path())} />}
            </If>
            <Text style={{ ...textStyle("caption"), flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
              {title()}
            </Text>
          </View>
          <Command searchable={false} ref={node => node.focus()} accessibilityLabel={title()} items={items()}
            listStyle={{ height: Math.min(256, Math.max(1, items().length) * rowHeight()) }}
            itemClass="rounded-md focus:bg-accent/10 hover:bg-accent/10"
            itemStyle={{ height: rowHeight(), paddingHorizontal: space.sm, justifyContent: "center" }}
            renderItem={item => <ListRowContent title={item.label} icon={entries().get(item.id)?.isDirectory ? "folder" : "file"}
              trailing={item.checked ? <Icon name="check" size={14} color={palette().accent} /> : undefined} />}
            empty={<Text style={{ ...textStyle("caption"), padding: space.xs }}>{current().message ?? tr("files.emptyFolder")}</Text>}
            onCancel={dismiss} onSelect={({ id }) => {
              const entry = entries().get(id);
              if (!entry || !page()) return;
              if (entry.isDirectory) void browse(id);
              else {
                dismiss();
                if (id !== props.path) props.onOpen(id);
              }
            }} />
        </View>
      </PopupOverlay>;
    }}</PopupPresence>
  </View>;
}

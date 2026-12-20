// The Space page (wave 22, P4; tauri-gap §4.3): a Space opened inside the app
// on every client, "{space} on {device}". The app's document runs in an NSH
// `WebView` (an iframe on the web target) wired to `spaceFrame.ts`, which
// sends every call to the Space's device. The ⋯ menu holds Open in window
// (desktop), Versions…, Customize…, Permissions…, Run on {device} (Spaces
// that use device capabilities), Stop and Close; the agent's "operate this
// Space" requests show as one quiet line above the frame.

import { cleanup, Clipboard, effect, platform, Scroll, signal, Text, View, WebView, type WebViewRef } from "nsh";
import { localizeHostError, tr } from "../i18n";
import { fleetActive } from "../bridge";
import { fleetDeviceById } from "../fleetStore";
import { toolDeviceId } from "../auxScope";
import { deviceContext, openLibrary, showDevice } from "../state";
import {
  compactLayout,
  concentricRadius,
  layout,
  palette,
  radii,
  space,
  textStyle,
  touchSlop,
  uiFontWeight,
} from "../theme";
import {
  applySpaceDraft,
  attachFrame,
  attachMessageFrame,
  closeSpacePage,
  discardSpaceDraft,
  dockOpenSpaceInAuxPane,
  grantSpaceWorkspace,
  moveSpaceTo,
  openSpace,
  openSpaceInAuxPane,
  openSpaceSheet,
  reopenSpace,
  reviewSpaceDraft,
  rollbackSpace,
  spaceAgentRequests,
  spaceDraft,
  spaceDraftDiff,
  spaceHostMode,
  spaceSession,
  spaceSheet,
  spaceSheetBusy,
  spaceSheetError,
  spaceVersions,
  spaceWindowAvailable,
  startSpaceDraft,
} from "../spaceViewStore";
import {
  loadSpaces,
  localizedSpace,
  openSpaceWindow,
  spaceOpening,
  spaceInCurrentCatalog,
  spacePermissionBadges,
  spaces,
  spacesBusy,
  spacesError,
  spacesCatalogDevice,
  stopSpaceWorker,
} from "../spacesStore";
import { pinnedSpaceIds, setSpacePinned, spacePinsReady } from "../spaceNavigationStore";
import { SPACE_FRAME_SHIM, type SpaceFrameSession } from "../spaceFrame";
import { ResourceList, ResourceRow } from "./ResourceList";
import { SpaceIcon, spaceIconName } from "./SpaceIcon";
import { DeviceBadge, StateMark, deviceException } from "./fleet";
import { Icon } from "./icons";
import { pressTransition, Spinner, tactileActiveStyle, desktopWheelLineHeight } from "./motion";
import { FloatingNotice, ModalDialog, pushToast, type DropdownMenuItem } from "./overlays";
import { Button, focusRingStyle, IconButton, InlineBanner } from "./primitives";
import { MoreMenu, InsetGroup, studioCompact } from "./studio";
import { LibraryInsetDivider, LibraryModalDivider, LibraryModalField, libraryTouchStyle } from "../scenes/LibraryChrome";

function deviceLabel(deviceId: string): string {
  if (!fleetActive() || !deviceId) return "";
  return fleetDeviceById(deviceId)?.name || deviceId;
}

let nextWebFrameChannelId = 0;

interface BrowserMessageEvent {
  data?: unknown;
}

interface BrowserHostWindow {
  parent?: BrowserHostWindow;
  location?: { protocol?: string; origin?: string; pathname?: string };
  addEventListener?: (type: string, listener: (event: BrowserMessageEvent) => void) => void;
  removeEventListener?: (type: string, listener: (event: BrowserMessageEvent) => void) => void;
}

function webHostContext(): { win: BrowserHostWindow; origin: string } | null {
  if (platform.os !== "web") return null;
  const win = (globalThis as { window?: BrowserHostWindow }).window;
  if (!win) return null;
  try {
    const host = win.parent && win.parent !== win ? win.parent : win;
    const origin = (host.location?.origin ?? "").replace(/\/+$/, "");
    if (
      typeof host.addEventListener === "function"
      && /^https?:\/\/[^/\s]+$/i.test(origin)
      && !(host.location?.pathname ?? "").startsWith("/app/")
    ) {
      return { win: host, origin };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Web-target Space host: mounts the OBP server's `/obp/miniapp-frame.html`
 * sandboxed iframe so MiniApp scripts execute under the frame's own CSP
 * without weakening the main shell's strict CSP or calling `eval`.
 */
function WebHostedMiniAppFrame(props: {
  session: SpaceFrameSession;
  html: () => string;
  hostWin: BrowserHostWindow;
  hostOrigin: string;
}) {
  const channelId = `obf-space-${++nextWebFrameChannelId}-${Math.random().toString(36).slice(2, 8)}`;
  let frame: WebViewRef | null = null;
  let hostReady = false;
  let lastRenderedHtml: string | null = null;
  let detachDeliver: (() => void) | null = null;
  const pendingOutbound: unknown[] = [];

  const postToHost = (payload: Record<string, unknown>) => {
    if (!frame) return;
    frame.postMessage(JSON.stringify({ __obfSpaceHost: channelId, ...payload }));
  };

  const flushOutbound = () => {
    if (!frame || !hostReady) return;
    while (pendingOutbound.length > 0) {
      postToHost({ type: "deliver", message: pendingOutbound.shift() });
    }
  };

  const sendRender = (html: string) => {
    if (!frame || !hostReady || !html || html === lastRenderedHtml) return;
    lastRenderedHtml = html;
    postToHost({ type: "render", html, shim: SPACE_FRAME_SHIM });
    flushOutbound();
  };

  const onHostMessage = (event: BrowserMessageEvent) => {
    const raw = event.data;
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    if (msg.__obfSpaceHost !== channelId) return;
    if (msg.type === "ready") {
      hostReady = true;
      sendRender(props.html());
    } else if (msg.type === "loaded") {
      void props.session.pageLoaded();
    } else if (msg.type === "message" && typeof msg.data === "string") {
      void props.session.receive(msg.data);
    }
  };

  props.hostWin.addEventListener?.("message", onHostMessage);
  detachDeliver = attachMessageFrame(message => {
    if (frame && hostReady && lastRenderedHtml !== null) {
      postToHost({ type: "deliver", message });
    } else if (pendingOutbound.length < 128) {
      pendingOutbound.push(message);
    }
  });

  effect(() => {
    const html = props.html();
    sendRender(html);
  });

  cleanup(() => {
    props.hostWin.removeEventListener?.("message", onHostMessage);
    detachDeliver?.();
    detachDeliver = null;
    frame = null;
  });

  return (
    <WebView
      ref={node => {
        frame = node;
        if (node && hostReady) sendRender(props.html());
      }}
      accessibilityLabel="space-frame"
      src={`${props.hostOrigin}/obp/miniapp-frame.html#${encodeURIComponent(channelId)}`}
      incognito
      onLoad={() => {
        hostReady = true;
        sendRender(props.html());
      }}
      onError={event => {
        const message = event.message || "error";
        if (props.session.status() === "ready" && /navigation to .* is not granted/i.test(message)) {
          pushToast(localizeHostError(message), "warning");
          return;
        }
        props.session.status.set("failed");
        props.session.error.set(message);
      }}
      style={{
        flex: 1,
        minHeight: 0,
        alignSelf: "stretch",
        backgroundColor: palette().canvas,
        borderRadius: concentricRadius(radii.lg, 1),
        overflow: "hidden",
      }}
    />
  );
}

/** The app's document and its bridge to the device. */
export function MiniAppFrame(props: { session: SpaceFrameSession }) {
  const host = webHostContext();
  let frame: WebViewRef | null = null;
  return (
    <If when={props.session.bootstrap()}>
      {boot => (
        <If
          when={host}
          else={
            <WebView
              ref={node => {
                frame = node;
                attachFrame(node ? script => frame?.injectJavaScript(script) : null);
              }}
              accessibilityLabel="space-frame"
              html={boot().html}
              baseUrl={boot().baseUrl}
              incognito
              injectedJavaScriptBeforeContentLoaded={SPACE_FRAME_SHIM}
              onMessage={event => void props.session.receive(event.data)}
              onLoad={() => void props.session.pageLoaded()}
              onError={event => {
                const message = event.message || "error";
                if (props.session.status() === "ready" && /navigation to .* is not granted/i.test(message)) {
                  pushToast(localizeHostError(message), "warning");
                  return;
                }
                props.session.status.set("failed");
                props.session.error.set(message);
              }}
              style={{
                flex: 1,
                minHeight: 0,
                alignSelf: "stretch",
                backgroundColor: palette().canvas,
                borderRadius: concentricRadius(radii.lg, 1),
                overflow: "hidden",
              }}
            />
          }
        >
          {ctx => (
            <WebHostedMiniAppFrame
              session={props.session}
              html={() => boot().html}
              hostWin={ctx().win}
              hostOrigin={ctx().origin}
            />
          )}
        </If>
      )}
    </If>
  );
}

/** What stands in for the frame while it is not live, with the one way forward. */
function FrameState(props: { session: SpaceFrameSession; name: string; device: string }) {
  const status = () => props.session.status();
  const message = () => {
    switch (status()) {
      case "opening":
        return props.device
          ? tr("spaces.p4.openingOn", { space: props.name, device: props.device })
          : tr("spaces.p4.opening", { space: props.name });
      case "released":
        return tr("spaces.p4.released", { space: props.name });
      case "replaced":
        return tr("spaces.p4.replaced", { space: props.name });
      case "failed":
        return tr("spaces.p4.failed", { error: localizeHostError(props.session.error()) });
      default:
        return "";
    }
  };
  return (
    <If when={status() !== "ready" && status() !== "closed"}>
      <View
        accessibilityLabel={`space-frame-${status()}`}
        style={{
          position: status() === "opening" && props.session.bootstrap() ? "absolute" : "relative",
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: space.md,
          padding: space.xxl,
          backgroundColor: palette().canvas,
        }}
      >
        <If when={status() === "opening"}>
          <Spinner size={16} />
        </If>
        <Text style={{ ...textStyle("body", { color: palette().textSecondary }), textAlign: "center", maxWidth: 360 }}>
          {message()}
        </Text>
        <If when={status() !== "opening"}>
          <Button
            label={status() === "failed" ? tr("spaces.p4.tryAgain") : tr("spaces.p4.openHere")}
            variant="secondary"
            size="sm"
            pill={false}
            accessibilityLabel="space-frame-reopen"
            style={libraryTouchStyle()}
            onPress={() => reopenSpace()}
          />
        </If>
      </View>
    </If>
  );
}

/** One quiet line while the agent works in this Space; it opens the request list. */
function AgentLine(props: { session: SpaceFrameSession; appId: string; onOpen: () => void }) {
  const entries = () => props.session.agentLog();
  const outside = () => spaceAgentRequests().filter(item => item.appId === props.appId);
  const latest = () => entries()[0] ?? null;
  const pending = () => entries().some(item => item.outcome === "pending") || outside().some(item => item.outcome === "pending");
  const count = () => entries().length + outside().length;
  return (
    <If when={count() > 0}>
      <View
        role="button"
        accessibilityLabel="space-agent-line"
        hitSlop={touchSlop(28)}
        onPress={() => props.onOpen()}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: compactLayout() ? layout.touchTarget : 28,
          paddingHorizontal: space.xs,
          borderRadius: radii.sm,
          cursor: "pointer",
          ...pressTransition(),
        }}
        hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
        activeStyle={tactileActiveStyle(0.99)}
        focusVisibleStyle={focusRingStyle()}
      >
        <StateMark state={pending() ? "working" : "done"} seen size={12} />
        <Text
          style={{
            ...textStyle("caption", { color: palette().textSecondary }),
            flexShrink: 1,
            minWidth: 0,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {pending()
            ? tr("spaces.p4.agentWorking", { action: latest()?.action || latest()?.method || "open" })
            : tr("spaces.p4.agentDone")}
        </Text>
        <Icon name="chevron-right" size={12} color={palette().textMuted} />
      </View>
    </If>
  );
}

function AgentSheet(props: { open: boolean; session: SpaceFrameSession; appId: string; onClose: () => void }) {
  const rows = () => [
    ...props.session.agentLog().map(item => ({
      id: item.requestId,
      label: item.action ? `${item.method} · ${item.action}` : item.method,
      outcome: item.outcome,
    })),
    ...spaceAgentRequests()
      .filter(item => item.appId === props.appId)
      .map(item => ({ id: item.requestId, label: item.action, outcome: item.outcome })),
  ];
  return (
    <ModalDialog
      open={props.open}
      title={tr("spaces.p4.agentTitle")}
      accessibilityLabel="space-agent-sheet"
      onClose={props.onClose}
    >
      <InsetGroup>
        <Each of={rows()} key={row => row.id}>
          {(row, index) => (
            <View
              style={{
                position: "relative",
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                minHeight: 40,
                paddingHorizontal: space.lg,
              }}
            >
              <If when={index() > 0}>
                <LibraryInsetDivider inset={36} />
              </If>
              <StateMark state={row().outcome === "pending" ? "working" : row().outcome === "refused" ? "failed" : "done"} seen size={12} />
              <Text
                style={{
                  ...textStyle("mono", { color: palette().text }),
                  flex: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {row().label}
              </Text>
              <Text style={textStyle("caption", { color: palette().textMuted })}>
                {row().outcome === "pending"
                  ? tr("state.working")
                  : row().outcome === "refused"
                    ? tr("spaces.p4.agentRefused")
                    : tr("spaces.p4.agentAnswered")}
              </Text>
            </View>
          )}
        </Each>
      </InsetGroup>
    </ModalDialog>
  );
}

function SheetError() {
  return (
    <If when={spaceSheetError()}>
      {error => <FloatingNotice tone="danger" message={localizeHostError(error())} />}
    </If>
  );
}

function VersionsSheet() {
  const current = () => spaces().find(item => item.id === openSpace()?.appId)?.version ?? null;
  return (
    <ModalDialog
      open={spaceSheet() === "versions"}
      title={tr("spaces.p4.versionsTitle")}
      accessibilityLabel="space-versions-sheet"
      onClose={() => spaceSheet.set(null)}
    >
      <View style={{ gap: space.md }}>
        <SheetError />
        <If when={spaceSheetBusy() && spaceVersions().length === 0}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36 }}>
            <Spinner size={14} />
            <Text style={textStyle("label", { color: palette().textMuted })}>{tr("common.loading")}</Text>
          </View>
        </If>
        <If when={!spaceSheetBusy() && spaceVersions().length === 0 && !spaceSheetError()}>
          <Text style={textStyle("label", { color: palette().textMuted })}>{tr("spaces.p4.noVersions")}</Text>
        </If>
        <If when={spaceVersions().length > 0}>
          <InsetGroup>
            <Each of={spaceVersions()} key={version => String(version)}>
              {(version, index) => (
                <View
                  style={{
                    position: "relative",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: 42,
                    paddingHorizontal: space.lg,
                  }}
                >
                  <If when={index() > 0}>
                    <LibraryInsetDivider />
                  </If>
                  <Text style={{ ...textStyle("body", { color: palette().text, tabular: true }), flex: 1 }}>
                    {tr("spaces.p4.version", { version: version() })}
                  </Text>
                  <If
                    when={current() !== version()}
                    else={<Text style={textStyle("caption", { color: palette().textMuted })}>{tr("spaces.p4.current")}</Text>}
                  >
                    <Button
                      label={tr("spaces.p4.restore")}
                      variant="secondary"
                      size="xs"
                      pill={false}
                      disabled={spaceSheetBusy()}
                      accessibilityLabel={`space-rollback-${version()}`}
                      onPress={() => void rollbackSpace(version())}
                    />
                  </If>
                </View>
              )}
            </Each>
          </InsetGroup>
        </If>
      </View>
    </ModalDialog>
  );
}

function DiffLines(props: { label: string; items: string[] }) {
  return (
    <If when={props.items.length > 0}>
      <View style={{ gap: space.hair }}>
        <Text style={textStyle("label", { color: palette().textSecondary })}>{props.label}</Text>
        <Text style={textStyle("mono", { color: palette().text })}>{props.items.join("\n")}</Text>
      </View>
    </If>
  );
}

function CustomizeSheet() {
  const diff = () => spaceDraftDiff();
  const noChange = () => {
    const value = diff();
    return Boolean(value && value.added.length === 0 && value.expanded.length === 0 && value.removed.length === 0);
  };
  return (
    <ModalDialog
      open={spaceSheet() === "customize"}
      title={tr("spaces.p4.customizeTitle")}
      subtitle={tr("spaces.p4.customizeSubtitle")}
      accessibilityLabel="space-customize-sheet"
      onClose={() => spaceSheet.set(null)}
      footer={
        <If
          when={spaceDraft()}
          else={
            <Button
              label={tr("spaces.p4.startDraft")}
              variant="primary"
              size="sm"
              pill={false}
              disabled={spaceSheetBusy()}
              accessibilityLabel="space-draft-start"
              onPress={() => void startSpaceDraft()}
            />
          }
        >
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button
              label={tr("spaces.p4.discard")}
              variant="ghost"
              size="sm"
              disabled={spaceSheetBusy()}
              accessibilityLabel="space-draft-discard"
              onPress={() => void discardSpaceDraft()}
            />
            <If
              when={diff()}
              else={
                <Button
                  label={tr("spaces.p4.review")}
                  variant="primary"
                  size="sm"
                  pill={false}
                  disabled={spaceSheetBusy()}
                  accessibilityLabel="space-draft-review"
                  onPress={() => void reviewSpaceDraft()}
                />
              }
            >
              <Button
                label={tr("spaces.p4.apply")}
                variant={diff()?.highRisk ? "danger" : "primary"}
                size="sm"
                pill={false}
                disabled={spaceSheetBusy()}
                accessibilityLabel="space-draft-apply"
                onPress={() => void applySpaceDraft()}
              />
            </If>
          </View>
        </If>
      }
    >
      <View style={{ gap: space.lg }}>
        <SheetError />
        <If when={spaceDraft()}>
          {draft => (
            <LibraryModalField label={tr("spaces.p4.draftFolder")} hint={tr("spaces.p4.draftHint")}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
                <Text
                  accessibilityLabel="space-draft-root"
                  style={{
                    ...textStyle("mono", { color: palette().text }),
                    flex: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                    backgroundColor: palette().surfaceSubtle,
                    borderRadius: radii.md,
                    borderCurve: "continuous",
                    paddingHorizontal: space.md,
                    paddingVertical: space.sm,
                  }}
                >
                  {draft().draftRoot}
                </Text>
                <IconButton
                  icon="copy"
                  size="sm"
                  tooltip={tr("spaces.p4.copyPath")}
                  accessibilityLabel="space-draft-copy"
                  onPress={() => void Clipboard.writeText(draft().draftRoot).then(() => pushToast(tr("spaces.p4.copied"), "success"))}
                />
              </View>
            </LibraryModalField>
          )}
        </If>
        <If when={diff()}>
          {value => (
            <View accessibilityLabel="space-draft-diff" style={{ gap: space.md }}>
              <LibraryModalDivider />
              <LibraryModalField label={tr("spaces.p4.permissionChange")}>
                <View style={{ gap: space.sm }}>
                  <If when={value().highRisk}>
                    <InlineBanner tone="warning" message={tr("spaces.p4.highRisk")} />
                  </If>
                  <If when={noChange()}>
                    <Text style={textStyle("label", { color: palette().textMuted })}>{tr("spaces.p4.noPermissionChange")}</Text>
                  </If>
                  <DiffLines label={tr("spaces.p4.added")} items={value().added} />
                  <DiffLines label={tr("spaces.p4.expanded")} items={value().expanded} />
                  <DiffLines label={tr("spaces.p4.removed")} items={value().removed} />
                </View>
              </LibraryModalField>
            </View>
          )}
        </If>
      </View>
    </ModalDialog>
  );
}

function PermissionsSheet(props: { permissionLabel: (id: string) => string }) {
  const meta = () => spaces().find(item => item.id === openSpace()?.appId) ?? null;
  const badges = () => {
    const value = meta();
    return value ? spacePermissionBadges(value) : [];
  };
  return (
    <ModalDialog
      open={spaceSheet() === "permissions"}
      title={tr("spaces.p4.permissionsTitle")}
      accessibilityLabel="space-permissions-sheet"
      onClose={() => spaceSheet.set(null)}
    >
      <View style={{ gap: space.lg }}>
        <SheetError />
        <If
          when={badges().length > 0}
          else={<Text style={textStyle("label", { color: palette().textMuted })}>{tr("spaces.p4.permissionsUnknown")}</Text>}
        >
          <InsetGroup>
            <Each of={badges()} key={id => id}>
              {(id, index) => (
                <View
                  style={{
                    position: "relative",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: 38,
                    paddingHorizontal: space.lg,
                  }}
                >
                  <If when={index() > 0}>
                    <LibraryInsetDivider inset={38} />
                  </If>
                  <Icon name="shield" size={14} color={palette().textMuted} />
                  <Text style={textStyle("body", { color: palette().text })}>{props.permissionLabel(id())}</Text>
                </View>
              )}
            </Each>
          </InsetGroup>
        </If>
        <LibraryModalDivider />
        <LibraryModalField label={tr("spaces.p4.grantsTitle")}>
          <If
            when={openSpace()?.workspacePath}
            else={<Text style={textStyle("caption", { color: palette().textMuted })}>{tr("spaces.p4.grantNeedsWorkspace")}</Text>}
          >
            {path => (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
                <Text
                  style={{
                    ...textStyle("mono", { color: palette().textSecondary }),
                    flex: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                  }}
                >
                  {path()}
                </Text>
                <Button
                  label={tr("spaces.p4.grantWorkspace")}
                  variant="secondary"
                  size="sm"
                  pill={false}
                  disabled={spaceSheetBusy()}
                  accessibilityLabel="space-grant-workspace"
                  style={libraryTouchStyle()}
                  onPress={() => void grantSpaceWorkspace()}
                />
              </View>
            )}
          </If>
        </LibraryModalField>
      </View>
    </ModalDialog>
  );
}

function pageMenuItems(): DropdownMenuItem[] {
  const current = openSpace();
  if (!current) return [];
  const items: DropdownMenuItem[] = [];
  if (spaceHostMode() !== "aux" && !compactLayout()) {
    items.push({
      id: "dock-aux",
      label: tr("spaces.aux.dockToSidebar"),
      icon: "panel-right",
      accessibilityLabel: "space-page-dock-aux",
      onSelect: () => dockOpenSpaceInAuxPane(),
    });
  }
  if (spaceWindowAvailable()) {
    items.push({
      id: "window",
      label: tr("spaces.openWindow"),
      icon: "external-link",
      disabled: spaceOpening() !== null,
      accessibilityLabel: "space-page-open-window",
      onSelect: () => void openSpaceWindow(current.appId),
    });
  }
  const owner = current.deviceId;
  if (owner === deviceContext() && spacesCatalogDevice() === owner && spaces().some(app => app.id === current.appId)) {
    const pinned = pinnedSpaceIds().includes(current.appId);
    items.push({
      id: "pin",
      label: tr(pinned ? "spaces.unpinFromSidebar" : "spaces.pinToSidebar"),
      icon: "pin",
      disabled: !spacePinsReady(),
      accessibilityLabel: "space-page-pin",
      onSelect: () => setSpacePinned(current.appId, !pinned, owner),
    });
  }
  items.push(
    {
      id: "versions",
      label: tr("spaces.p4.versionsItem"),
      icon: "history",
      accessibilityLabel: "space-page-versions",
      onSelect: () => openSpaceSheet("versions"),
    },
    {
      id: "customize",
      label: tr("spaces.p4.customizeItem"),
      icon: "edit",
      accessibilityLabel: "space-page-customize",
      onSelect: () => openSpaceSheet("customize"),
    },
    {
      id: "permissions",
      label: tr("spaces.p4.permissionsItem"),
      icon: "shield",
      accessibilityLabel: "space-page-permissions",
      onSelect: () => openSpaceSheet("permissions"),
    },
  );
  if (current.needsDevice && fleetActive()) {
    for (const deviceId of current.devices.filter(id => id && id !== current.deviceId)) {
      items.push({
        id: `run-${deviceId}`,
        label: tr("spaces.p4.runOn", { device: deviceLabel(deviceId) || deviceId }),
        icon: "swap",
        accessibilityLabel: `space-page-run-${deviceId}`,
        onSelect: () => moveSpaceTo(deviceId),
      });
    }
  }
  items.push(
    {
      id: "stop",
      label: tr("spaces.stopWorkerTitle"),
      icon: "stop",
      separator: true,
      accessibilityLabel: "space-page-stop",
      onSelect: () => void stopSpaceWorker(current.appId),
    },
    {
      id: "close",
      label: tr("spaces.p4.close"),
      icon: "close",
      accessibilityLabel: "space-page-close",
      onSelect: () => closeSpacePage(),
    },
  );
  return items;
}

/** The open Space: header, the agent line, the frame and its sheets. */
export function SpacePage(props: { permissionLabel: (id: string) => string }) {
  const agentOpen = signal(false);
  cleanup(() => {
    if (spaceHostMode() === "page") {
      closeSpacePage();
    }
  });
  return (
    <If when={openSpace()}>
      {current => (
        <View accessibilityLabel="space-page" style={{ flex: 1, minHeight: 0, gap: space.sm }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.md,
              minHeight: layout.topBarHeight,
              paddingHorizontal: studioCompact() ? layout.phoneGutter : space.xxl,
            }}
          >
            <IconButton
              icon="arrow-left"
              size={compactLayout() ? "md" : "sm"}
              tooltip={tr("spaces.p4.back")}
              accessibilityLabel="space-page-back"
              style={
                compactLayout()
                  ? {
                      width: layout.touchTarget,
                      height: layout.touchTarget,
                      minWidth: layout.touchTarget,
                      minHeight: layout.touchTarget,
                    }
                  : undefined
              }
              onPress={() => closeSpacePage()}
            />
            <Text
              style={{
                ...textStyle("sectionTitle", { color: palette().text }),
                flexShrink: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {current().name}
            </Text>
            <If when={deviceLabel(current().deviceId)}>
              {name => {
                const dev = () => fleetDeviceById(current().deviceId);
                return (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1, minWidth: 0 }}>
                    <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("spaces.p4.on")}</Text>
                    <DeviceBadge
                      name={name()}
                      kind={dev()?.hostKind}
                      exception={dev() ? deviceException(dev()!.state) : undefined}
                      onPress={dev() ? () => showDevice(current().deviceId) : undefined}
                    />
                  </View>
                );
              }}
            </If>
            <View style={{ flex: 1 }} />
            <If when={!compactLayout()}>
              <IconButton
                icon="panel-right"
                size="sm"
                tooltip={tr("spaces.aux.dockToSidebar")}
                accessibilityLabel="space-page-dock-sidebar"
                onPress={() => dockOpenSpaceInAuxPane()}
              />
            </If>
            <MoreMenu
              accessibilityLabel="space-page-more"
              tooltip={tr("spaces.spaceActions")}
              items={pageMenuItems()}
            />
          </View>
          <If when={spaceSession()}>
            {session => (
              <View
                style={{
                  flex: 1,
                  minHeight: 0,
                  gap: space.sm,
                  paddingHorizontal: studioCompact() ? layout.phoneGutter : space.xxl,
                  paddingBottom: studioCompact() ? layout.phoneGutter : space.xxl,
                }}
              >
                <AgentLine session={session()} appId={current().appId} onOpen={() => agentOpen.set(true)} />
                <View
                  style={{
                    flex: 1,
                    minHeight: 0,
                    position: "relative",
                    borderRadius: radii.lg,
                    borderWidth: 1,
                    borderColor: palette().borderSubtle,
                    overflow: "hidden",
                  }}
                >
                  <If when={session().status() !== "released" && session().status() !== "replaced"}>
                    <MiniAppFrame session={session()} />
                  </If>
                  <FrameState session={session()} name={current().name} device={deviceLabel(current().deviceId)} />
                </View>
                <AgentSheet
                  open={agentOpen()}
                  session={session()}
                  appId={current().appId}
                  onClose={() => agentOpen.set(false)}
                />
              </View>
            )}
          </If>
          <VersionsSheet />
          <CustomizeSheet />
          <PermissionsSheet permissionLabel={props.permissionLabel} />
        </View>
      )}
    </If>
  );
}

/**
 * Right-sidebar (`auxPane`) presentation for any Space (MiniApp): renders the
 * active Space beside the normal session, or a quick picker of installed Spaces
 * when none is open yet.
 */
export function MiniAppAuxPane() {
  const agentOpen = signal(false);
  if (spaces().length === 0 && !spacesBusy()) {
    void loadSpaces();
  }
  const switcherItems = (): DropdownMenuItem[] =>
    spaces().map(item => {
      const copy = localizedSpace(item);
      return {
        id: `aux-space-${item.id}`,
        label: copy.name,
        icon: spaceIconName(item.icon),
        accessibilityLabel: `aux-space-pick-${item.id}`,
        onSelect: () => openSpaceInAuxPane({ appId: item.id, name: copy.name, deviceId: toolDeviceId() }),
      };
    });

  return (
    <View
      testID="miniapp-aux-pane"
      accessibilityLabel="miniapp-aux-pane"
      style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column", backgroundColor: palette().canvas }}
    >
      <If
        when={openSpace() && spaceSession() && spaceHostMode() === "aux" ? { current: openSpace()!, session: spaceSession()! } : null}
        else={
          <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }}>
            <View style={{ width: "100%", maxWidth: layout.pageWidth + space.xxl * 2, alignSelf: "center",
              padding: compactLayout() ? layout.phoneGutter : space.xxl, gap: space.lg }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center",
                justifyContent: "space-between", gap: space.sm }}>
                <Text role="header" style={textStyle("sectionTitle")}>{tr("spaces.polish.installedSection")}</Text>
                <Button label={tr("spaces.aux.openLibrary")} variant="ghost" size="sm" trailingIcon="chevron-right"
                  style={{ paddingHorizontal: space.sm, marginRight: -space.sm }}
                  accessibilityLabel="aux-space-browse-library" onPress={() => openLibrary("spaces")} />
              </View>
              <If when={spacesError()}>
                {error => <InlineBanner tone="danger" message={localizeHostError(error())}
                  actionLabel={tr("common.retry")} onAction={() => void loadSpaces()} />}
              </If>
              <If when={spacesBusy() && spaces().length === 0}>
                <View style={{ paddingVertical: space.lg, alignItems: "center" }}>
                  <Spinner size={space.lg} />
                </View>
              </If>
              <If when={!spacesBusy() && !spacesError() && spaces().length === 0}>
                <Text style={textStyle("smallBody", { color: palette().textSecondary })}>{tr("spaces.emptyTitle")}</Text>
              </If>
              <If when={spaces().length > 0}>
                <ResourceList items={spaces()} keyOf={item => item.id} accessibilityLabel="aux-space-list">
                  {item => {
                    const copy = () => localizedSpace(item());
                    return (
                      <ResourceRow
                        title={copy().name}
                        label={`aux-space-open-${item().id}`}
                        description={copy().description || tr("common.noDescription")}
                        leading={<SpaceIcon icon={item().icon} size={space.lg} color={palette().textSecondary} />}
                        trailing={<Icon name="chevron-right" size={space.md} color={palette().textMuted} />}
                        onOpen={() => openSpaceInAuxPane({ appId: item().id, name: copy().name, deviceId: toolDeviceId() })}
                      />
                    );
                  }}
                </ResourceList>
              </If>
            </View>
          </Scroll>
        }
      >
        {pair => (
          <View style={{ flex: 1, minHeight: 0, flexDirection: "column" }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                paddingHorizontal: space.md,
                paddingVertical: space.xs,
                borderBottomWidth: 1,
                borderColor: palette().borderSubtle,
              }}
            >
              <SpaceIcon icon={pair().current.deviceId === spacesCatalogDevice()
                ? spaceInCurrentCatalog(pair().current.appId)?.icon ?? "layout-grid" : "layout-grid"} size={space.lg} color={palette().textSecondary} />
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
                {pair().current.name}
              </Text>
              <If when={switcherItems().length > 1}>
                <MoreMenu
                  accessibilityLabel="aux-space-switcher"
                  tooltip={tr("spaces.aux.switchSpace")}
                  items={switcherItems()}
                />
              </If>
              <IconButton
                icon="close"
                size="xs"
                tooltip={tr("spaces.p4.close")}
                accessibilityLabel="aux-space-close-active"
                onPress={() => closeSpacePage()}
              />
            </View>
            <View style={{ flex: 1, minHeight: 0, padding: space.xs, gap: space.xs }}>
              <AgentLine session={pair().session} appId={pair().current.appId} onOpen={() => agentOpen.set(true)} />
              <View
                style={{
                  flex: 1,
                  minHeight: 0,
                  position: "relative",
                  borderRadius: radii.md,
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  overflow: "hidden",
                }}
              >
                <If when={pair().session.status() !== "released" && pair().session.status() !== "replaced"}>
                  <MiniAppFrame session={pair().session} />
                </If>
                <FrameState
                  session={pair().session}
                  name={pair().current.name}
                  device={deviceLabel(pair().current.deviceId)}
                />
              </View>
            </View>
            <AgentSheet
              open={agentOpen()}
              session={pair().session}
              appId={pair().current.appId}
              onClose={() => agentOpen.set(false)}
            />
            <VersionsSheet />
            <CustomizeSheet />
            <PermissionsSheet permissionLabel={id => id} />
          </View>
        )}
      </If>
    </View>
  );
}

/** Apps of the account that live on other devices: open one there. */
export function ElsewhereList(props: {
  apps: Array<{ appId: string; name: string; description: string; icon?: string; devices: Array<{ deviceId: string }>; needsDevice: boolean }>;
  onOpen: (appId: string, deviceId: string) => void;
}) {
  return (
    <ResourceList items={props.apps} keyOf={app => app.appId} accessibilityLabel="spaces-elsewhere">
      {app => {
        const primaryDeviceId = () => app().devices[0]?.deviceId ?? "";
        const dev = () => fleetDeviceById(primaryDeviceId());
        return (
          <ResourceRow
            title={app().name}
            description={app().description || tr("common.noDescription")}
            label={`space-elsewhere-${app().appId}`}
            leading={<SpaceIcon icon={app().icon || "layout-grid"} size={space.lg} color={palette().textSecondary} />}
            trailing={<>
              <DeviceBadge
                name={deviceLabel(primaryDeviceId()) || tr("spaces.p4.anotherDevice")}
                kind={dev()?.hostKind}
                exception={dev() ? deviceException(dev()!.state) : undefined}
              />
              <Icon name="chevron-right" size={space.md} color={palette().textMuted} />
            </>}
            onOpen={() => props.onOpen(app().appId, primaryDeviceId())}
          />
        );
      }}
    </ResourceList>
  );
}


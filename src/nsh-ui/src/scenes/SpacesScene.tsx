import { TabGroup } from "../ui/TabGroup";
import { cleanup, computed, effect, Image, Scroll, signal, Text, untracked, View, type ScrollRef, type ViewRef } from "nsh";
import { backendConnection } from "../bridge";
import { rendererAssets } from "../documentRenderers";
import { Editor } from "nsh/base";
import { formatCount, formatPlural, lineCountOf } from "../format";
import { localizeHostError, tr } from "../i18n";
import { installedSpaceRows } from "../installedSpaceCatalog";
import {
  cancelDeleteSpace,
  closeSpaceInspector,
  confirmDeleteSpace,
  confirmingDeleteSpaceId,
  hasCurrentSpaceCatalog,
  inspectSpace,
  localizedSpace,
  loadSpaces,
  requestDeleteSpace,
  runningSpaceWorkers,
  runningWorkerSet,
  selectedSpaceDetail,
  selectedSpaceId,
  selectedSpaceSourceCode,
  selectedSpaceVersions,
  spaceInspectorBusy,
  spaces,
  spacesBusy,
  spacesCatalogDevice,
  spacesError,
  spaceInCurrentCatalog,
  spaceSourceTab,
  spacesInitialLoad,
  stopSpaceWorker,
  subscribeSpaceEvents,
  spacePermissionBadges,
  type SpaceMeta,
  type SpaceSourceTab,
  openSpaceWindow,
  spaceOpening,
  spaceWindowBlockedReason,
} from "../spacesStore";
import { loadSpacePins, pinnedSpaceIds, setSpacePinned, spacePinsReady } from "../spaceNavigationStore";
import {
  compactLayout,
  fontMono,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  textStyle,
  uiFontWeight,
} from "../theme";
import { deviceContext } from "../state";
import {
  LibraryActionButton,
  LibraryDetailHeader,
  LibraryModalDivider,
  LibraryModalField,
  LibraryRefreshButton,
  LibraryToolbar,
  libraryBodyStyle,
  libraryTouchStyle,
  spaceDetailHeaderHidden,
} from "./LibraryChrome";
import { StateMark, stateColor } from "../ui/fleet";
import { Icon } from "../ui/icons";
import { createEditorStyles, inferCodeLanguage } from "../ui/markdown";
import { Spinner, desktopWheelLineHeight } from "../ui/motion";
import { FloatingNotice, ModalDialog, type DropdownMenuItem } from "../ui/overlays";
import {
  MarketListingDetails,
  MiniAppMarketView,
  MiniAppSubmissionsView,
  PackageImportModal,
  SpaceCatalogToolbar,
} from "../ui/MiniAppMarket";
import {
  clearDeletedMarketInstall,
  closeMarketListing,
  enterMarket,
  installedMarketSummaries,
  installedMarketSummariesSupported,
  loadInstalledMarketSummaries,
  loadMarketOrigins,
  loadSubmissions,
  marketDetailSlug,
  marketDetailTarget,
  marketLoading,
  marketOrigins,
  openMarketListing,
  openPackageImport,
  spacesView,
  submissionsLoading,
  type MarketCategory,
  type MarketSort,
  type SpacesView,
} from "../miniAppMarketStore";
import {
  Badge,
  Button,
  IconButton,
  InlineBanner,
  InlineDeleteConfirm,
  SegmentedTabs,
  type SegmentedTabOption,
} from "../ui/primitives";
import {
  InsetGroup,
  InsetRow,
  MoreMenu,
  StudioBody,
  StudioEmpty,
  StudioHeader,
  StudioSection,
  trackStudioWidth,
} from "../ui/studio";
import { CardsSection } from "../ui/cardView"; // wave22-p3
import { SpacePinButton, SpaceStatusLabel, SpaceSystemAppRow, SpaceWindowButton } from "../ui/SpaceDetailActions";
import { ResourceList, ResourceRow, ResourceSkeleton } from "../ui/ResourceList";
import { SpaceIcon, spaceIconName } from "../ui/SpaceIcon";
import { changeSpaceSystemApp, spaceSystemAppBusy, spaceSystemAppScope } from "../spaceSystemAppStore";
import { cardsDeviceForLibrary, loadDeviceCards } from "../desktopCardsStore"; // wave22-p3
import { ElsewhereList, SpacePage } from "../ui/miniAppFrame"; // wave22-p4
import {
  accountCatalogLoading,
  closeSpacePage,
  openInstalledSpace,
  loadAccountCatalog,
  openSpace,
  openSpaceInAuxPane,
  openSpacePage,
  spaceHostMode,
  spaceOpenBlockedReason,
  spacesElsewhere,
} from "../spaceViewStore"; // wave22-p4

function sourceTabs(): ReadonlyArray<SegmentedTabOption<SpaceSourceTab>> {
  return [
    { value: "html", label: tr("spaces.tabHtml") },
    { value: "css", label: tr("spaces.tabCss") },
    { value: "ui_js", label: tr("spaces.tabUiJs") },
    { value: "worker_js", label: tr("spaces.tabWorkerJs") },
  ];
}

/** The label of a host permission badge id. */
function localizePermission(id: string): string {
  if (id === "filesystem") return tr("spaces.permFilesystem");
  if (id === "shell") return tr("spaces.permShell");
  if (id === "network") return tr("spaces.permNetwork");
  if (id === "node_worker") return tr("spaces.permNodeWorker");
  if (id === "ai_bridge") return tr("spaces.permAiBridge");
  if (id === "agent_bridge") return tr("spaces.permAgentBridge");
  if (id === "sandboxed_ui") return tr("spaces.permSandboxedUi");
  return id;
}

const INSPECTOR_TAG_CAP = 8;

function sourceTabFilename(tab: SpaceSourceTab): string {
  if (tab === "html") return "index.html";
  if (tab === "css") return "styles.css";
  if (tab === "ui_js") return "ui.js";
  return "worker.js";
}

export { spaceIconName };

/** A quiet inline list: "Permissions  Filesystem · Network". Each item is its own text. */
function QuietList(props: { label: string; items: ReadonlyArray<string>; overflow?: string }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space.xs, rowGap: space.hair, minWidth: 0 }}>
      <Text
        style={{
          color: palette().textMuted,
          fontSize: textSize(12),
          lineHeight: textLineHeight(12, 1.45),
          marginRight: space.xs,
        }}
      >
        {props.label}
      </Text>
      <Each of={props.items} key="index">
        {(item, index) => (
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
            <If when={index() > 0}>
              <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.45) }}>
                ·
              </Text>
            </If>
            <Text
              style={{
                color: palette().textSecondary,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.45),
              }}
            >
              {item()}
            </Text>
          </View>
        )}
      </Each>
      <If when={props.overflow ?? ""}>
        {more => (
          <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.45) }}>
            {more()}
          </Text>
        )}
      </If>
    </View>
  );
}

function viewTabs(): ReadonlyArray<SegmentedTabOption<SpacesView>> {
  return [
    { value: "library", label: tr("spaces.p4.apps"), accessibilityLabel: "spaces-view-library" },
    { value: "cards", label: tr("spaces.p4.cards"), accessibilityLabel: "spaces-view-cards" },
    { value: "market", label: tr("market.viewMarket"), accessibilityLabel: "spaces-view-market" },
    { value: "submissions", label: tr(compactLayout() ? "market.mySubmissionsShort" : "market.viewSubmissions"), accessibilityLabel: "spaces-view-submissions" },
  ];
}

function refreshCurrentView(): void {
  const view = spacesView();
  if (view === "market") enterMarket();
  else if (view === "submissions") void loadSubmissions();
  else if (view === "cards") void loadDeviceCards(cardsDeviceForLibrary());
  else if (view === "library") {
    void loadSpaces();
    void loadMarketOrigins();
    void loadAccountCatalog();
  }
}

function currentViewBusy(): boolean {
  const view = spacesView();
  if (view === "market") return marketLoading();
  if (view === "submissions") return submissionsLoading();
  return spacesBusy();
}

function openElsewhereSpace(appId: string, deviceId: string): void {
  const app = spacesElsewhere().find(item => item.appId === appId);
  if (!app) return;
  openSpacePage({
    appId,
    name: app.name,
    deviceId,
    devices: app.devices.map(device => device.deviceId),
    needsDevice: app.needsDevice,
  });
}

async function deleteSpaceAndUpdateListing(appId: string): Promise<void> {
  if (spaceSystemAppBusy() === appId) return;
  const device = deviceContext();
  const connection = backendConnection();
  const isCurrent = () => device === deviceContext() && connection === backendConnection();
  if (!await confirmDeleteSpace(appId) || !isCurrent()) return;
  clearDeletedMarketInstall(appId);
  await loadSpacePins();
  if (isCurrent()) setSpacePinned(appId, false, device);
}

function spaceMenuItems(space: SpaceMeta, running: boolean, onManage?: () => void): DropdownMenuItem[] {
  const owner = deviceContext();
  const pinned = pinnedSpaceIds().includes(space.id);
  const systemAppBlocked = Boolean(spaceSystemAppScope().blocked);
  const systemAppBusy = spaceSystemAppBusy();
  return [
    {
      id: "open",
      label: tr("spaces.p4.open"),
      icon: "layout-grid",
      disabled: Boolean(spaceOpenBlockedReason()),
      accessibilityLabel: `space-menu-open-inline-${space.id}`,
      onSelect: () => openInstalledSpace({ id: space.id, name: localizedSpace(space).name }, owner),
    },
    ...(!compactLayout()
      ? [{
          id: "open-sidebar",
          label: tr("spaces.aux.dockToSidebar"),
          icon: "panel-right" as const,
          disabled: Boolean(spaceOpenBlockedReason()),
          accessibilityLabel: `space-menu-open-sidebar-${space.id}`,
          onSelect: () => openSpaceInAuxPane({ appId: space.id, name: localizedSpace(space).name, deviceId: owner }),
        }]
      : []),
    {
      id: "open-window",
      label: tr("spaces.openWindow"),
      icon: "external-link",
      disabled: Boolean(spaceWindowBlockedReason()) || spaceOpening() !== null,
      accessibilityLabel: `space-menu-open-${space.id}`,
      onSelect: () => void openSpaceWindow(space.id),
    },
    {
      id: "add-system-app",
      label: tr("spaces.systemApp.add"),
      icon: "download",
      hint: systemAppBlocked ? tr("spaces.systemApp.unsupported") : undefined,
      disabled: systemAppBlocked || systemAppBusy !== null,
      accessibilityLabel: `space-menu-system-add-${space.id}`,
      onSelect: () => void changeSpaceSystemApp(space, "install"),
    },
    {
      id: "inspect",
      label: tr("spaces.inspectSource"),
      icon: "code",
      accessibilityLabel: `space-menu-inspect-${space.id}`,
      onSelect: () => void inspectSpace(space.id),
    },
    ...(onManage ? [{
      id: "manage",
      label: tr("market.manage"),
      icon: "layout-grid" as const,
      accessibilityLabel: `space-menu-manage-${space.id}`,
      onSelect: onManage,
    }] : []),
    {
      id: "pin",
      label: tr(pinned ? "spaces.unpinFromSidebar" : "spaces.pinToSidebar"),
      icon: "pin",
      disabled: !spacePinsReady() || spacesCatalogDevice() !== owner,
      accessibilityLabel: `space-menu-pin-${space.id}`,
      onSelect: () => setSpacePinned(space.id, !pinned, owner),
    },
    {
      id: "stop",
      label: tr("spaces.stopWorkerTitle"),
      icon: "stop",
      disabled: !running || spacesBusy(),
      accessibilityLabel: `space-menu-stop-${space.id}`,
      onSelect: () => void stopSpaceWorker(space.id),
    },
    { id: "sep", label: "", separator: true },
    {
      id: "delete",
      label: tr("spaces.deleteSpace"),
      icon: "trash",
      danger: true,
      disabled: spacesBusy() || systemAppBusy === space.id,
      confirmDelete: true,
      confirmAccessibilityLabel: `space-delete-confirm-${space.id}`,
      accessibilityLabel: `space-menu-delete-${space.id}`,
      onSelect: () => void deleteSpaceAndUpdateListing(space.id),
    },
  ];
}

function InstalledSpaceRow(props: {
  space: () => SpaceMeta;
  updateAvailable: boolean;
  onManage?: () => void;
  onDetails: () => void;
  onRef: (node: ViewRef | null) => void;
}) {
  const app = props.space;
  const copy = () => localizedSpace(app());
  const running = () => runningWorkerSet().has(app().id);
  return (
    <ResourceRow
      title={copy().name}
      leading={<SpaceIcon icon={app().icon} color={palette().textSecondary} size={space.lg} />}
      testID={`space-details-${app().id}`}
      label={tr("spaces.detail.open", { name: copy().name })}
      description={copy().description}
      viewRef={props.onRef}
      onOpen={props.onDetails}
      metadata={
        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0, gap: space.xs }}>
          <Text style={{ ...textStyle("caption", { tabular: true }), numberOfLines: 1 }}>{`v${app().version}`}</Text>
          <If when={running()}>
            <View accessibilityLabel={`space-running-${app().id}`} accessibilityDescription={tr("spaces.workerRunning")}
              style={{ flexDirection: "row", gap: space.xs, alignItems: "center", minWidth: 0, flexShrink: 1 }}>
              <StateMark state="working" size={space.md} />
              <Text style={{ ...textStyle("caption", { color: stateColor("working") }),
                numberOfLines: 1, flexShrink: 1, textOverflow: "ellipsis" }}>{tr("spaces.workerRunning")}</Text>
            </View>
          </If>
          <If when={props.updateAvailable}>
            <Text accessibilityLabel={`space-update-${app().id}`}
              style={{ ...textStyle("caption", { color: stateColor("needs_you") }),
                numberOfLines: 1, flexShrink: 1, textOverflow: "ellipsis" }}>{tr("market.updateAvailable")}</Text>
          </If>
        </View>
      }
      actions={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <IconButton
            icon="play"
            size={compactLayout() ? "lg" : "sm"}
            boxSize={compactLayout() ? layout.touchTarget : undefined}
            accessibilityLabel={`space-open-${app().id}`}
            tooltip={spaceOpenBlockedReason() || tr("spaces.p4.open")}
            disabled={Boolean(spaceOpenBlockedReason())}
            onPress={() => openInstalledSpace({ id: app().id, name: copy().name })}
          />
          <MoreMenu
            accessibilityLabel={`space-more-${app().id}`}
            tooltip={tr("spaces.spaceActions")}
            items={spaceMenuItems(app(), running(), props.onManage)}
          />
        </View>
      }
    />
  );
}

function InstalledSpaceDetails(props: {
  space: () => SpaceMeta;
  backText?: string;
  onBack: () => void;
  onViewListing?: (listingId: string) => void;
  listingButtonRef?: (node: ViewRef | null) => void;
}) {
  const app = props.space;
  const copy = () => localizedSpace(app());
  const origin = () => Object.values(marketOrigins()).find(value => value.appId === app().id);
  const source = () => tr(app().id.startsWith("builtin-") ? "spaces.detail.builtIn"
    : origin() ? "spaces.detail.market" : "spaces.detail.installed");
  const version = () => `v${origin()?.releaseNumber ?? app().version}`;
  const running = () => runningWorkerSet().has(app().id);
  const launch = () => openInstalledSpace({ id: app().id, name: copy().name });
  const tags = () => [...new Set(copy().tags)];
  return (
    <View
      accessibilityLabel="space-installed-details"
      style={{ flex: 1, minHeight: 0, flexDirection: "column", backgroundColor: palette().canvas }}
    >
      <LibraryDetailHeader
        showDeviceScope
        backLabel={props.backText ?? tr("spaces.p4.back")}
        backAccessibilityLabel="space-detail-back"
        onBack={props.onBack}
        leading={<SpaceIcon icon={app().icon} color={palette().textSecondary} size={36} />}
        title={
          <Text role="header" style={{ ...textStyle("pageTitle"), minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
            {copy().name}
          </Text>
        }
        subtitle={
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
            <Text style={textStyle("caption", { color: palette().textMuted, tabular: true })}>
              {`${source()} · ${version()}`}
            </Text>
            <Each of={tags()} key={tag => tag}>
              {tag => <Badge tone="neutral" label={tag()} />}
            </Each>
          </View>
        }
        extra={
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap",
            columnGap: space.sm, rowGap: compactLayout() ? 0 : space.sm }}>
            <Button
              label={tr("spaces.p4.open")}
              leadingIcon="play"
              variant="primary"
              size="sm"
              pill={false}
              accessibilityLabel="space-detail-launch"
              disabled={Boolean(spaceOpenBlockedReason())}
              style={libraryTouchStyle()}
              onPress={launch}
            />
            <SpacePinButton appId={app().id} accessibilityLabel="space-detail-pin" />
            <SpaceWindowButton appId={app().id} accessibilityLabel="space-detail-window" />
            <If when={props.onViewListing && origin()?.listingId}>
              {listingId => (
                <Button
                  label={tr("market.viewListing")}
                  leadingIcon="package"
                  variant="secondary"
                  size="sm"
                  pill={false}
                  accessibilityLabel="space-detail-market-listing"
                  buttonRef={props.listingButtonRef}
                  style={libraryTouchStyle()}
                  onPress={() => props.onViewListing?.(listingId())}
                />
              )}
            </If>
            <Button
              label={tr("spaces.inspectSource")}
              leadingIcon="code"
              variant="secondary"
              size="sm"
              pill={false}
              accessibilityLabel="space-detail-source"
              style={libraryTouchStyle()}
              onPress={() => void inspectSpace(app().id)}
            />
            <If when={running()}>
              <Button
                label={tr("spaces.stopWorkerTitle")}
                leadingIcon="stop"
                variant="secondary"
                size="sm"
                pill={false}
                disabled={spacesBusy()}
                accessibilityLabel="space-detail-stop"
                style={libraryTouchStyle()}
                onPress={() => void stopSpaceWorker(app().id)}
              />
            </If>
            <InlineDeleteConfirm
              confirming={confirmingDeleteSpaceId() === app().id}
              disabled={spacesBusy() || spaceSystemAppBusy() === app().id}
              onConfirmingChange={next => (next ? requestDeleteSpace(app().id) : cancelDeleteSpace())}
              label={tr("spaces.deleteSpace")}
              icon="trash"
              variant="danger"
              size="sm"
              pill={false}
              buttonStyle={libraryTouchStyle()}
              accessibilityLabel="space-detail-delete"
              confirmAccessibilityLabel="space-detail-delete-confirm"
              onConfirm={() => void deleteSpaceAndUpdateListing(app().id)}
            />
          </View>
        }
      />

      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }}>
        <StudioBody style={{ ...libraryBodyStyle(), paddingTop: space.xl }}>
          <If when={copy().description || spaceOpenBlockedReason()}>
            <View style={{ gap: space.md, minWidth: 0 }}>
              <If when={copy().description}>
                {description => <Text style={textStyle("prose")}>{description()}</Text>}
              </If>
              <If when={spaceOpenBlockedReason()}>
                {reason => <InlineBanner tone="neutral" message={reason()} />}
              </If>
            </View>
          </If>

          <If when={rendererAssets()?.spaceShowcases?.[app().id]}>
            {showcase => (
              <Image
                src={showcase()}
                accessibilityLabel={tr("spaces.detail.showcase", { name: copy().name })}
                style={{ width: "100%", aspectRatio: 16 / 9, borderRadius: radii.lg, backgroundColor: palette().surfaceSubtle }}
              />
            )}
          </If>

          <StudioSection title={tr("spaces.detail.information")}>
            <InsetGroup>
              <InsetRow first label={tr("spaces.detail.version")} value={version()} />
              <InsetRow label={tr("spaces.detail.source")} value={source()} />
              <InsetRow label={tr("spaces.detail.status")} trailing={<SpaceStatusLabel running={running()} />} />
              <SpaceSystemAppRow app={app} />
            </InsetGroup>
          </StudioSection>

          <StudioSection title={tr("spaces.polish.permissions")}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
              <Each of={spacePermissionBadges(app())} key={badge => badge}>
                {badge => <Badge tone="neutral" label={localizePermission(badge())} />}
              </Each>
              <If when={spacePermissionBadges(app()).length === 0}>
                <Text style={textStyle("body", { color: palette().textSecondary })}>{tr("spaces.detail.noPermissions")}</Text>
              </If>
            </View>
          </StudioSection>
        </StudioBody>
      </Scroll>
    </View>
  );
}

function SpaceInspectorModal() {
  const lineCount = computed(() => lineCountOf(selectedSpaceSourceCode()));
  const copy = () => {
    const detail = selectedSpaceDetail();
    return detail ? localizedSpace(detail) : undefined;
  };
  const visibleTags = () => {
    const tags = copy()?.tags;
    return tags?.length ? tags : undefined;
  };

  return (
    <ModalDialog
      open={Boolean(selectedSpaceId())}
      title={copy()?.name ?? tr("spaces.inspectTitle")}
      subtitle={
        selectedSpaceDetail()
          ? `${selectedSpaceDetail()!.category} · v${selectedSpaceDetail()!.version} · ${selectedSpaceDetail()!.runtimeProfile}`
          : tr("spaces.loadingMeta")
      }
      size="lg"
      onClose={() => closeSpaceInspector()}
      footer={
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
          <If when={Boolean(selectedSpaceId())}>
            <InlineDeleteConfirm
              confirming={Boolean(confirmingDeleteSpaceId() && confirmingDeleteSpaceId() === selectedSpaceId())}
              onConfirmingChange={next => {
                const id = selectedSpaceId();
                if (next && id) requestDeleteSpace(id);
                else cancelDeleteSpace();
              }}
              label={tr("spaces.deleteSpace")}
              icon="trash"
              variant="danger"
              size="sm"
              pill={false}
              disabled={spacesBusy() || spaceSystemAppBusy() === selectedSpaceId()}
              accessibilityLabel="space-inspector-delete"
              confirmAccessibilityLabel="space-inspector-delete-confirm"
              onConfirm={() => {
                const id = selectedSpaceId();
                if (id) void deleteSpaceAndUpdateListing(id);
              }}
            />
          </If>

          <View style={{ flex: 1, minWidth: space.sm }} />

          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm, flexShrink: 0 }}>
            <If when={Boolean(selectedSpaceId() && runningWorkerSet().has(selectedSpaceId()!))}>
              <Button
                label={tr("spaces.stopWorkerTitle")}
                variant="secondary"
                size="sm"
                pill={false}
                leadingIcon="stop"
                disabled={spacesBusy()}
                accessibilityLabel="space-inspector-stop"
                style={libraryTouchStyle()}
                onPress={() => {
                  const id = selectedSpaceId();
                  if (id) void stopSpaceWorker(id);
                }}
              />
            </If>
            <Button
              label={tr("common.close")}
              variant="ghost"
              size="sm"
              accessibilityLabel="space-inspector-close"
              style={libraryTouchStyle()}
              onPress={() => closeSpaceInspector()}
            />
            <If when={Boolean(selectedSpaceId()) && !spaceWindowBlockedReason()}>
              <Button
                label={tr("spaces.openWindow")}
                variant="primary"
                size="sm"
                pill={false}
                leadingIcon="external-link"
                disabled={spaceOpening() !== null}
                accessibilityLabel="space-inspector-open"
                style={libraryTouchStyle()}
                onPress={() => {
                  const id = selectedSpaceId();
                  if (id) void openSpaceWindow(id);
                }}
              />
            </If>
          </View>
        </View>
      }
    >
      <View style={{ gap: space.lg }}>
        <If when={spaceInspectorBusy()}>
          <View style={{ padding: space.xxl, alignItems: "center", gap: space.sm }}>
            <Spinner size={18} />
            <Text
              style={{
                color: palette().textMuted,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.4),
              }}
            >
              {tr("spaces.loadingSource")}
            </Text>
          </View>
        </If>

        <If when={!spaceInspectorBusy() ? selectedSpaceDetail() : null}>
          {detail => (
            <View style={{ gap: space.lg }}>
              <Text
                style={{
                  minWidth: 0,
                  color: palette().textSecondary,
                  fontSize: textSize(13),
                  lineHeight: textLineHeight(13, 1.5),
                }}
              >
                {copy()?.description || tr("spaces.noManifestDesc")}
              </Text>

              <View style={{ gap: space.xs }}>
                <QuietList
                  label={tr("spaces.polish.permissions")}
                  items={spacePermissionBadges(detail()).map(localizePermission)}
                />
                <If when={visibleTags()}>
                  {tags => (
                    <QuietList
                      label={tr("spaces.polish.tags")}
                      items={tags().slice(0, INSPECTOR_TAG_CAP)}
                      overflow={
                        tags().length > INSPECTOR_TAG_CAP
                          ? tr("spaces.overflowTags", {
                              count: formatCount(tags().length - INSPECTOR_TAG_CAP),
                            })
                          : ""
                      }
                    />
                  )}
                </If>
              </View>

              <If when={detail().originalPrompt}>
                {prompt => (
                  <>
                    <LibraryModalDivider />
                    <LibraryModalField label={tr("spaces.originalPrompt")}>
                      <Text
                        style={{
                          minWidth: 0,
                          color: palette().text,
                          fontSize: textSize(13),
                          lineHeight: textLineHeight(13, 1.52),
                        }}
                      >
                        {prompt()}
                      </Text>
                    </LibraryModalField>
                  </>
                )}
              </If>

              <If when={selectedSpaceVersions().length > 0}>
                <>
                  <LibraryModalDivider />
                  <LibraryModalField
                    label={tr("spaces.savedVersions", {
                      count: formatCount(selectedSpaceVersions().length),
                    })}
                  >
                    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.md, rowGap: space.xs }}>
                      <Each of={selectedSpaceVersions()} key={v => v.version}>
                        {ver => (
                          <Text
                            style={{
                              color:
                                ver().label === `v${detail().version}` ? palette().text : palette().textSecondary,
                              fontSize: textSize(13),
                              fontWeight: uiFontWeight(ver().label === `v${detail().version}` ? "600" : "400"),
                              fontVariant: ["tabular-nums"],
                              lineHeight: textLineHeight(13, 1.4),
                            }}
                          >
                            {ver().label}
                          </Text>
                        )}
                      </Each>
                    </View>
                  </LibraryModalField>
                </>
              </If>

              {/* Syntax-highlighted Read-Only Source Bundle Viewer */}
              <View style={{ gap: space.sm }}>
                <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal scrollbar={false} style={{ maxWidth: "100%", minWidth: 0 }}>
                  <SegmentedTabs
                    size="sm"
                    options={sourceTabs()}
                    value={spaceSourceTab()}
                    onChange={next => spaceSourceTab.set(next)}
                  />
                </Scroll>

                <View
                  style={{
                    borderRadius: radii.md,
                    borderCurve: "continuous",
                    borderWidth: 1,
                    borderColor: palette().borderSubtle,
                    backgroundColor: palette().canvas,
                    overflow: "hidden",
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.sm,
                      paddingHorizontal: space.md,
                      paddingVertical: space.sm,
                      borderBottomWidth: 1,
                      borderColor: palette().borderSubtle,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
                      <Icon name="file-code" size={12} color={palette().textMuted} />
                      <Text
                        style={{
                          minWidth: 0,
                          color: palette().textSecondary,
                          fontFamily: fontMono(),
                          fontSize: textSize(12),
                          fontWeight: "500",
                          lineHeight: textLineHeight(12, 1.35),
                          numberOfLines: 1,
                          textOverflow: "ellipsis",
                        }}
                      >
                        {sourceTabFilename(spaceSourceTab())}
                      </Text>
                    </View>
                    <Text
                      style={{
                        flexShrink: 0,
                        color: palette().textMuted,
                        fontFamily: fontMono(),
                        fontSize: textSize(12),
                        fontVariant: ["tabular-nums"],
                        lineHeight: textLineHeight(12, 1.35),
                      }}
                    >
                      {formatPlural(lineCount(), "format.lineOne", "format.lineOther")}
                    </Text>
                  </View>

                  <View style={{ height: 280 }}>
                    <Editor
                      value={selectedSpaceSourceCode()}
                      language={inferCodeLanguage(sourceTabFilename(spaceSourceTab()))}
                      readOnly={true}
                      lineNumbers={true}
                      fontSize={textSize(12)}
                      softWrap={true}
                      styles={createEditorStyles()}
                      accessibilityLabel="space-source-editor"
                      style={{ flex: 1 }}
                    />
                  </View>
                </View>
              </View>
            </View>
          )}
        </If>
      </View>
    </ModalDialog>
  );
}

export function SpacesScene(props: { embedded?: boolean }) {
  void loadSpacePins();
  const installedDetail = signal<{ appId: string; from: "library" | "market" } | null>(null);
  const marketFromAppCard = signal<string | null>(null);
  const query = signal("");
  const category = signal<MarketCategory>("all");
  const installedSort = signal<MarketSort>("downloads");
  const keyword = computed(() => query().trim().toLowerCase());
  const hasFilters = () => Boolean(keyword()) || category() !== "all";
  const matchesCategory = (value: string) => category() === "all" || value?.toLowerCase() === category();
  const matchesText = (fields: string[]) => fields.some(value => value?.toLowerCase().includes(keyword()));
  const installedListingIds = computed(() => {
    if (!hasCurrentSpaceCatalog()) return [];
    const appIds = new Set(spaces().map(app => app.id));
    return Object.values(marketOrigins()).filter(origin => appIds.has(origin.appId))
      .map(origin => origin.listingId).sort();
  });
  const rankingsAvailable = () => installedMarketSummaries().items.size > 0;
  const effectiveSort = (): MarketSort => rankingsAvailable() ? installedSort() : "newest";
  const visibleInstalled = computed(() => installedSpaceRows(
    spaces(), marketOrigins(), installedMarketSummaries().items,
    { keyword: keyword(), category: category(), sort: effectiveSort() },
  ));
  const visibleElsewhere = computed(() => spacesElsewhere().filter(app =>
    matchesCategory(app.category) && (!keyword() || matchesText([app.name, app.description]))));
  const resetFilters = () => {
    query.set("");
    category.set("all");
  };
  const marketFromInstalled = () => spacesView() === "library" && installedDetail()?.from === "library"
    && Boolean(marketDetailTarget());
  const detailedMarket = () => Boolean(marketDetailTarget())
    && (spacesView() === "market" || (spacesView() === "library" && (marketFromInstalled() || Boolean(marketFromAppCard()))));
  const detailedSpace = () => {
    const detail = installedDetail();
    if (!detail || (detail.from === "market" ? !detailedMarket() : spacesView() !== "library")) return;
    return spaceInCurrentCatalog(detail.appId);
  };
  const spacePageOpen = () => Boolean(openSpace()) && spaceHostMode() === "page";
  const marketCovered = () => Boolean(spacePageOpen() || (installedDetail()?.from === "market" && detailedSpace()));
  const installedCovered = () => Boolean(spacePageOpen() || marketFromInstalled());
  let manageButton: ViewRef | null = null;
  let listingButton: ViewRef | null = null;
  let catalogOffset = 0;
  let restoreOffset: number | null = null;
  let appliedOffset: number | null = null;
  let viewport: ScrollRef | null = null;
  let viewportHeight = 0;
  let contentHeight = 0;
  let focusOnReturn: { view: SpacesView; key: string } | null = null;
  function stopRestoringCatalog() {
    restoreOffset = null;
    appliedOffset = null;
  }
  function restoreCatalog() {
    if (!viewport || restoreOffset === null || !viewportHeight || !contentHeight) return;
    const offset = Math.min(restoreOffset, Math.max(0, contentHeight - viewportHeight));
    if (offset === appliedOffset) return;
    appliedOffset = offset;
    viewport.scrollTo({ y: offset, animated: false });
    if (offset === 0) stopRestoringCatalog();
  }
  function rememberCatalogReturn(view: SpacesView, key: string | null) {
    focusOnReturn = key === null ? null : { view, key };
    restoreOffset = catalogOffset;
  }
  function restoreCardFocus(view: SpacesView, key: string, node: ViewRef | null) {
    if (!node || focusOnReturn?.view !== view || focusOnReturn.key !== key) return;
    focusOnReturn = null;
    queueMicrotask(() => node.focus());
  }
  function backFromInstalledDetails() {
    const detail = installedDetail();
    if (detail?.from === "market") queueMicrotask(() => manageButton?.focus());
    else rememberCatalogReturn("library", detail?.appId ?? null);
    closeSpaceInspector();
    installedDetail.set(null);
  }
  function backToMarket() {
    if (marketFromInstalled()) queueMicrotask(() => listingButton?.focus());
    else if (marketFromAppCard()) rememberCatalogReturn("library", marketFromAppCard());
    else rememberCatalogReturn("market", marketDetailSlug());
    marketFromAppCard.set(null);
    closeMarketListing();
  }
  let catalogDevice = deviceContext();
  let catalogConnection = backendConnection();
  effect(() => {
    const device = deviceContext();
    const connection = backendConnection();
    if (device === catalogDevice && connection === catalogConnection) return;
    catalogDevice = device;
    catalogConnection = connection;
    catalogOffset = 0;
    stopRestoringCatalog();
    focusOnReturn = null;
    installedDetail.set(null);
    marketFromAppCard.set(null);
    closeMarketListing();
    resetFilters();
    installedSort.set("downloads");
  });
  effect(() => {
    const detail = installedDetail();
    if (detail && !spacesBusy() && hasCurrentSpaceCatalog() && !spaceInCurrentCatalog(detail.appId)) {
      if (detail.from === "market") untracked(() => clearDeletedMarketInstall(detail.appId));
      else if (marketFromInstalled()) closeMarketListing();
      installedDetail.set(null);
    }
  });
  const toolbarActions = () => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: compactLayout() ? 0 : space.sm }}>
      <If when={currentViewBusy() && !spacesInitialLoad()}>
        <Spinner size={14} />
      </If>
      <LibraryRefreshButton
        accessibilityLabel="spaces-refresh"
        tooltip={tr("spaces.refreshTooltip")}
        disabled={currentViewBusy()}
        onPress={() => refreshCurrentView()}
      />
      <If when={spacesView() === "library"}>
        <LibraryActionButton
          label={tr("market.import.open")}
          leadingIcon="download"
          accessibilityLabel="spaces-import-package"
          onPress={() => openPackageImport()}
        />
      </If>
    </View>
  );
  const viewSelector = () => (
    <TabGroup size="sm" accessibilityLabel="spaces-views" items={viewTabs()} value={spacesView()} onChange={next => spacesView.set(next)} />
  );
  const spaceViewTabs = () => (
    <If when={props.embedded && compactLayout()} else={
      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal scrollbar={false} style={{ maxWidth: "100%", minWidth: 0 }}>{viewSelector()}</Scroll>
    }>
      {viewSelector()}
    </If>
  );
  effect(() => {
    spaceDetailHeaderHidden.set(Boolean(spacePageOpen() || detailedSpace() || detailedMarket()));
  });
  effect(() => {
    // The device the Library looks at (fleet) or the driven peer (older backends).
    void deviceContext();
    void backendConnection();
    untracked(() => {
      void loadSpaces();
      void loadMarketOrigins();
      void loadAccountCatalog();
    });
  });
  // Each view reads its own host state when it is shown (and again when the
  // driven device changes), so a hidden view costs nothing.
  effect(() => {
    void deviceContext();
    void backendConnection();
    const view = spacesView();
    untracked(() => {
      if (installedDetail()?.from !== view) installedDetail.set(null);
      if (view === "market") enterMarket();
      else {
        marketFromAppCard.set(null);
        closeMarketListing();
        if (view === "submissions") void loadSubmissions();
      }
    });
  });
  effect(() => {
    if (spacesView() !== "library") return;
    const ids = installedListingIds();
    void installedMarketSummariesSupported();
    untracked(() => void loadInstalledMarketSummaries(ids));
  });
  const unsubscribe = subscribeSpaceEvents();
  cleanup(() => {
    unsubscribe();
    closeMarketListing();
    spaceDetailHeaderHidden.set(false);
  });
  // wave22-p4: a Space page belongs to the device it opened on.
  let openedFor = deviceContext();
  effect(() => {
    const device = deviceContext();
    if (device !== openedFor) {
      openedFor = device;
      if (openSpace()?.deviceId && openSpace()?.deviceId !== device) closeSpacePage();
    }
  });

  return (
    <View
      onLayout={trackStudioWidth}
      style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column", backgroundColor: palette().canvas }}
    >
      <If when={spacePageOpen()}>
        <SpacePage permissionLabel={localizePermission} />
      </If>
      <If when={detailedSpace()}>
        {app => (
          <View
            accessibilityElementsHidden={installedCovered()}
            style={{ flex: 1, minHeight: 0, display: installedCovered() ? "none" : "flex" }}
          >
            <InstalledSpaceDetails
              space={app}
              onBack={backFromInstalledDetails}
              backText={installedDetail()?.from === "market" ? tr("market.backToListing") : undefined}
              listingButtonRef={node => {
                listingButton = node;
              }}
              onViewListing={
                installedDetail()?.from === "library"
                  ? listingId => {
                      if (spaceInCurrentCatalog(app().id)) void openMarketListing({ listingId });
                    }
                  : undefined
              }
            />
          </View>
        )}
      </If>
      <If when={detailedMarket()}>
        <View
          accessibilityElementsHidden={marketCovered()}
          style={{ flex: 1, minHeight: 0, display: marketCovered() ? "none" : "flex" }}
        >
          <MarketListingDetails
            backText={marketFromInstalled() ? tr("market.backToInstalled") : undefined}
            onBack={backToMarket}
            manageButtonRef={node => {
              manageButton = node;
            }}
            onManage={appId => {
              if (!spaceInCurrentCatalog(appId) || !detailedMarket()) return;
              if (marketFromInstalled()) backToMarket();
              else installedDetail.set({ appId, from: "market" });
            }}
          />
        </View>
      </If>
      <If when={!spacePageOpen() && !detailedSpace() && !detailedMarket()}>
        <Scroll
          wheelLineHeight={desktopWheelLineHeight()}
          testID="spaces-catalog-scroll"
          smoothWheel
          ref={node => {
            viewport = node;
            if (!node) {
              viewportHeight = 0;
              contentHeight = 0;
            }
          }}
          onLayout={event => {
            viewportHeight = event.bounds.size.height;
            queueMicrotask(restoreCatalog);
          }}
          onWheel={stopRestoringCatalog}
          onTouchStart={stopRestoringCatalog}
          onKeyDown={stopRestoringCatalog}
          onScrollDragStart={stopRestoringCatalog}
          scrollEventThrottle={64}
          onScroll={event => {
            if (appliedOffset !== null && Math.abs(event.offset.y - appliedOffset) < 1) stopRestoringCatalog();
            if (!installedDetail() && !marketDetailTarget() && restoreOffset === null) {
              catalogOffset = Math.max(0, event.offset.y);
            }
          }}
          style={{ flex: 1, minHeight: 0 }}
        >
          <View
            onLayout={event => {
              contentHeight = event.bounds.size.height;
              queueMicrotask(restoreCatalog);
            }}
          >
            <If
              when={props.embedded}
              else={
                <StudioHeader
                  title={tr("spaces.title")}
                  subtitle={tr("spaces.subtitle")}
                  actions={toolbarActions()}
                  extra={spaceViewTabs()}
                />
              }
            >
              <LibraryToolbar accessibilityLabel="spaces-toolbar" leading={spaceViewTabs()} primary={toolbarActions()} />
            </If>
            <StudioBody style={props.embedded
              ? { ...libraryBodyStyle(), gap: compactLayout() ? space.xs : space.lg }
              : undefined}>
              <If when={spacesView() === "market"}>
                <MiniAppMarketView onCardRef={(slug, node) => restoreCardFocus("market", slug, node)} />
              </If>
              <If when={spacesView() === "submissions"}>
                <MiniAppSubmissionsView />
              </If>
              {/* wave22-p3 cards, under Library › Spaces › Cards (wave22-p4). */}
              <If when={spacesView() === "cards"}>
                <CardsSection deviceId={cardsDeviceForLibrary()} hideHeader />
              </If>
              <If when={spacesView() === "library"}>
                <SpaceCatalogToolbar
                  scope="spaces"
                  query={query()}
                  placeholder={tr("spaces.searchPlaceholder")}
                  onQueryChange={query.set}
                  category={category()}
                  onCategoryChange={category.set}
                  sort={{ value: effectiveSort(), onChange: installedSort.set, rankingsAvailable: rankingsAvailable() }}
                />

                <If when={installedMarketSummaries().status === "unsupported"}>
                  <InlineBanner tone="neutral" message={tr("market.installedRankingsOutdated")} />
                </If>
                <If when={installedMarketSummaries().status === "unavailable"}>
                  <InlineBanner
                    tone="neutral"
                    message={tr("market.installedRankingsUnavailable")}
                    actionLabel={tr("common.retry")}
                    onAction={() => void loadInstalledMarketSummaries(installedListingIds())}
                  />
                </If>

                <StudioSection
                  title={tr("spaces.polish.installedSection")}
                  accessibilityLabel="spaces-installed-section"
                  count={formatCount(spaces().length)}
                  trailing={
                    <If when={runningSpaceWorkers().length > 0}>
                      <Text style={textStyle("caption", { tabular: true })}>
                        {formatPlural(runningSpaceWorkers().length, "spaces.activeWorkersOne", "spaces.activeWorkers")}
                      </Text>
                    </If>
                  }
                >
                  <If when={spaces().length === 0 && spacesBusy() && spacesInitialLoad()}>
                    <ResourceSkeleton />
                  </If>
                  <If when={!hasFilters() && spaces().length === 0 && !spacesError() && !(spacesBusy() && spacesInitialLoad())}>
                    <StudioEmpty
                      icon="layout-grid"
                      message={tr("spaces.emptyTitle")}
                      detail={tr("spaces.emptySubtitle")}
                    />
                  </If>
                  <If
                    when={
                      hasFilters() &&
                      !spacesBusy() &&
                      !accountCatalogLoading() &&
                      !spacesError() &&
                      installedMarketSummaries().status !== "loading" &&
                      visibleInstalled().length === 0 &&
                      visibleElsewhere().length === 0
                    }
                  >
                    <StudioEmpty
                      accessibilityLabel="spaces-no-matches"
                      icon="search"
                      message={tr("market.emptyTitle")}
                      detail={tr("market.emptyFiltered")}
                      action={
                        <Button
                          label={tr("common.resetFilter")}
                          variant="secondary"
                          size="sm"
                          pill={false}
                          accessibilityLabel="spaces-reset-filters"
                          style={libraryTouchStyle()}
                          onPress={resetFilters}
                        />
                      }
                    />
                  </If>
                  <If when={visibleInstalled().length > 0}>
                    <ResourceList items={visibleInstalled()} keyOf={item => item.app.id}>
                      {item => (
                        <InstalledSpaceRow
                          space={() => item().app}
                          updateAvailable={item().updateAvailable}
                          onManage={
                            item().listing
                              ? () => {
                                  if (spaceInCurrentCatalog(item().app.id)) {
                                    installedDetail.set({ appId: item().app.id, from: "library" });
                                  }
                                }
                              : undefined
                          }
                          onDetails={() => {
                            const { app, listing } = item();
                            if (!spaceInCurrentCatalog(app.id)) return;
                            if (listing) {
                              marketFromAppCard.set(app.id);
                              void openMarketListing({ listingId: listing.listingId });
                            } else {
                              installedDetail.set({ appId: app.id, from: "library" });
                            }
                          }}
                          onRef={node => restoreCardFocus("library", item().app.id, node)}
                        />
                      )}
                    </ResourceList>
                  </If>
                </StudioSection>

                {/* wave22-p4: the account's Spaces that live on other devices. */}
                <If when={visibleElsewhere().length > 0}>
                  <StudioSection title={tr("spaces.p4.elsewhereTitle")} accessibilityLabel="spaces-elsewhere-section">
                    <ElsewhereList apps={visibleElsewhere()} onOpen={openElsewhereSpace} />
                  </StudioSection>
                </If>
                {/* wave22-p4: Spaces open inside the app everywhere; only "Open in window" is desktop-only. */}
              </If>
            </StudioBody>
          </View>
        </Scroll>
      </If>

      <If when={spacesError()}>
        {error => <FloatingNotice tone="danger" message={localizeHostError(error())} />}
      </If>
      <SpaceInspectorModal />
      <PackageImportModal />
    </View>
  );
}

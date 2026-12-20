// Spaces > Market and Submissions: the MiniApp market in the calm studio
// language. Display only — every number, permission and decision is the host's
// (`src/miniAppMarketStore.ts`); this file draws it.

import { openUrl, Scroll, Text, View, type ViewRef } from "nsh";
import { Icon as LibraryIcon } from "../../../../design-system/packages/nsh-ui/src/icon";
import { formatCount, formatDate } from "../format";
import { localizeHostError, tr } from "../i18n";
import {
  canWithdrawSubmission,
  cancelMarketInstallPrompt,
  closePackageImport,
  confirmingWithdrawId,
  confirmMarketInstallPrompt,
  importInspectedPackage,
  inspectPackage,
  installMarketListing,
  loadMarket,
  loadMoreMarket,
  loadSubmissions,
  MARKET_CATEGORIES,
  MARKET_RELEASES_COLLAPSED,
  marketActionBusy,
  marketCanUpdate,
  marketCategory,
  marketCategoryLabel,
  marketDetail,
  marketDetailError,
  marketDetailLoading,
  marketDetailTarget,
  marketError,
  marketInstalled,
  marketInstalledYanked,
  marketInstalling,
  marketInstallPrompt,
  marketItems,
  marketLoading,
  marketLoadingMore,
  marketNextCursor,
  marketOrigins,
  marketPermissionLines,
  marketQuery,
  marketReleasesExpanded,
  marketSignInRequired,
  marketSort,
  marketUnsupported,
  marketWorkspaceBlockedReason,
  openMarketListing,
  packageImportBusy,
  packageImportError,
  packageImportOpen,
  packageImportPath,
  packageInspection,
  rateMarketListing,
  refreshMarketListing,
  setMarketCategory,
  setMarketQuery,
  setMarketSort,
  setPackageImportPath,
  submissions,
  submissionsError,
  submissionsLoaded,
  submissionsLoading,
  submissionsSignInRequired,
  submissionStatusLabel,
  toggleMarketFavorite,
  withdrawingSubmissionId,
  withdrawSubmission,
  type MarketCategory,
  type MarketListing,
  type MarketSort,
  type MarketSubmission,
} from "../miniAppMarketStore";
import { openInstalledSpace, spaceOpenBlockedReason } from "../spaceViewStore";
import { localizedSpace, spaceInCurrentCatalog } from "../spacesStore";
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
  touchSlop,
  uiFontScale,
  uiFontWeight,
} from "../theme";
import {
  LibraryCard,
  LibraryDetailHeader,
  LibraryFilterBar,
  LibraryModalDivider,
  LibraryModalField,
  libraryBodyStyle,
  libraryTouchStyle,
} from "../scenes/LibraryChrome";
import { openAccountAuthModal } from "./AccountAuthModal";
import { MarketScreenshots } from "./MarketScreenshots";
import { SpacePinButton, SpaceWindowButton } from "./SpaceDetailActions";
import { stateColor } from "./fleet";
import { Icon } from "./icons";
import { SpaceIcon } from "./SpaceIcon";
import { pressTransition, Spinner, tactileActiveStyle, desktopWheelLineHeight } from "./motion";
import { FloatingNotice, ModalDialog, pushToast, SelectDropdown, type SelectDropdownOption } from "./overlays";
import { resolveTooltip, Badge, Button, focusRingStyle, InlineBanner, InlineConfirmBar, InlineDeleteConfirm, InputBox, SearchField } from "./primitives";
import {
  GalleryGrid,
  GallerySkeleton,
  InsetGroup,
  InsetRow,
  StudioBody,
  StudioEmpty,
  StudioSection,
} from "./studio";

function MarketGlyph(props: { shape: "heart" | "star"; filled: () => boolean; color: () => string; size?: number }) {
  return <LibraryIcon name={props.shape} size={props.size ?? 14} filled={props.filled()} tint={props.color()} />;
}

// ── Shared bits ───────────────────────────────────────────────────────────────

function MutedLine(props: { text: string; mono?: boolean; accessibilityLabel?: string }) {
  return (
    <Text
      accessibilityLabel={props.accessibilityLabel}
      style={{
        minWidth: 0,
        color: palette().textMuted,
        fontFamily: props.mono ? fontMono() : undefined,
        fontSize: textSize(12),
        lineHeight: textLineHeight(12, 1.45),
      }}
    >
      {props.text}
    </Text>
  );
}

function BodyText(props: { text: string; secondary?: boolean }) {
  return (
    <Text
      style={{
        minWidth: 0,
        color: props.secondary ? palette().textSecondary : palette().text,
        fontSize: textSize(13),
        lineHeight: textLineHeight(13, 1.5),
      }}
    >
      {props.text}
    </Text>
  );
}

/** "4.6 · 1,234 downloads · 31 favorites", paired with a vector star glyph. */
function listingStats(item: MarketListing): string {
  return [
    item.ratingAverage.toFixed(1),
    tr("market.downloads", { count: formatCount(item.downloadCount) }),
    tr("market.favorites", { count: formatCount(item.favoriteCount) }),
  ].join(" · ");
}

function sortOptions(rankingsAvailable = true): ReadonlyArray<SelectDropdownOption<MarketSort>> {
  return [
    { value: "newest", label: tr("market.sortNewest") },
    { value: "downloads", label: tr("market.sortDownloads"), disabled: !rankingsAvailable },
    { value: "rating", label: tr("market.sortRating"), disabled: !rankingsAvailable },
  ];
}

// ── Market view ───────────────────────────────────────────────────────────────

function MarketCard(props: { item: () => MarketListing; onRef: (node: ViewRef | null) => void }) {
  const installed = () => Boolean(marketOrigins()[props.item().listingId]);
  const copy = () => localizedSpace(props.item());
  return (
    <LibraryCard
      testID={`market-card-${props.item().slug}`}
      label={tr("spaces.detail.open", { name: copy().name })}
      description={copy().description}
      onOpen={() => void openMarketListing({ slug: props.item().slug })}
      viewRef={props.onRef}
      style={{ minHeight: 148 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
        <SpaceIcon icon={props.item().icon} color={palette().textSecondary} />
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            color: palette().text,
            fontSize: textSize(14),
            fontWeight: uiFontWeight("600"),
            lineHeight: textLineHeight(14, 1.35),
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {copy().name}
        </Text>
        <If when={installed()}>
          <Text
            accessibilityLabel={`market-installed-${props.item().slug}`}
            style={{
              flexShrink: 0,
              color: palette().accent,
              fontSize: textSize(12),
              fontWeight: uiFontWeight("500"),
              lineHeight: textLineHeight(12, 1.3),
            }}
          >
            {tr("market.installedMark")}
          </Text>
        </If>
      </View>
      <Text
        style={{
          minWidth: 0,
          color: palette().textMuted,
          fontSize: textSize(12),
          fontVariant: ["tabular-nums"],
          lineHeight: textLineHeight(12, 1.4),
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {[marketCategoryLabel(props.item().category), `v${props.item().latestRelease}`, props.item().ownerLogin]
          .filter(Boolean)
          .join(" · ")}
      </Text>
      <Text
        style={{
          marginTop: space.hair,
          minWidth: 0,
          color: palette().textSecondary,
          fontSize: textSize(13),
          lineHeight: textLineHeight(13, 1.5),
          numberOfLines: 2,
          textOverflow: "ellipsis",
        }}
      >
        {copy().description || tr("common.noDescription")}
      </Text>
      <View style={{ flex: 1 }} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
        <MarketGlyph shape="star" size={12} filled={() => true} color={() => palette().textMuted} />
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            color: palette().textMuted,
            fontSize: textSize(12),
            fontVariant: ["tabular-nums"],
            lineHeight: textLineHeight(12, 1.4),
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {listingStats(props.item())}
        </Text>
      </View>
    </LibraryCard>
  );
}

export function SpaceCatalogToolbar(props: {
  scope: "spaces" | "market";
  query: string;
  placeholder: string;
  onQueryChange: (value: string) => void;
  category: MarketCategory;
  onCategoryChange: (value: MarketCategory) => void;
  sort?: { value: MarketSort; onChange: (value: MarketSort) => void; rankingsAvailable?: boolean };
}) {
  // Allow the pair of filters to wrap as a unit. Return the whole row to
  // the search field when editing a query, or when labels need more space.
  const fieldWidth = () => Math.min(120, Math.ceil(2 * layout.touchTarget * Math.max(1, uiFontScale())));
  const filterStyle = () => compactLayout() ? { flexGrow: 1 } : undefined;
  const categoryOptions = (): ReadonlyArray<SelectDropdownOption<MarketCategory>> =>
    MARKET_CATEGORIES.map(value => ({
      value,
      label: marketCategoryLabel(value),
      accessibilityLabel: `${props.scope}-category-${value}`,
    }));
  return (
    <LibraryFilterBar inset inlineFilters>
      <SearchField
        surface="filter"
        size="sm"
        pill={false}
        value={props.query}
        placeholder={compactLayout() ? tr("common.search") : props.placeholder}
        testID={`${props.scope}-search-field`}
        accessibilityLabel={`${props.scope}-search`}
        onChange={props.onQueryChange}
        style={{
          flex: 1,
          minWidth: compactLayout() ? props.query ? "100%" : fieldWidth() : 0,
        }}
      />
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: space.sm,
          flexGrow: compactLayout() ? 1 : 0,
          flexShrink: 0,
          minWidth: 0,
          maxWidth: compactLayout() ? "100%" : undefined,
        }}
      >
        <SelectDropdown
          surface="filter"
          options={categoryOptions()}
          value={props.category}
          size="sm"
          minWidth={compactLayout() ? fieldWidth() : 140}
          accessibilityLabel={`${props.scope}-category`}
          style={filterStyle()}
          onChange={props.onCategoryChange}
        />
        <If when={props.sort}>
          {sort => (
            <SelectDropdown
              surface="filter"
              options={sortOptions(sort().rankingsAvailable)}
              value={sort().value}
              size="sm"
              minWidth={compactLayout() ? fieldWidth() : 132}
              accessibilityLabel={`${props.scope}-sort`}
              style={filterStyle()}
              onChange={value => sort().onChange(value)}
            />
          )}
        </If>
      </View>
    </LibraryFilterBar>
  );
}

export function MiniAppMarketView(props: { onCardRef: (slug: string, node: ViewRef | null) => void }) {
  const hasMarketFilters = () => Boolean(marketQuery().trim()) || marketCategory() !== "all";
  return (
    <View accessibilityLabel="market-catalog" style={{ gap: space.lg, minWidth: 0 }}>
      <SpaceCatalogToolbar
        scope="market"
        query={marketQuery()}
        placeholder={tr("market.searchPlaceholder")}
        onQueryChange={setMarketQuery}
        category={marketCategory()}
        onCategoryChange={setMarketCategory}
        sort={{ value: marketSort(), onChange: setMarketSort }}
      />

      <If when={marketLoading() && marketItems().length === 0 && !marketError()}>
        <GallerySkeleton count={4} height={148} minColumn={280} />
      </If>
      <If when={!marketLoading() ? marketError() : ""}>
        {error => (
          <StudioEmpty
            accessibilityLabel={marketUnsupported() ? "market-unsupported" : "market-error"}
            icon={marketUnsupported() ? "info" : "warning"}
            tone={marketUnsupported() ? "neutral" : "danger"}
            message={marketUnsupported() ? tr("market.unsupportedTitle") : tr("market.catalogFailed")}
            detail={localizeHostError(error())}
            action={
              <If when={!marketUnsupported()}>
                <Button
                  label={tr("market.retry")}
                  variant="secondary"
                  size="sm"
                  pill={false}
                  leadingIcon="refresh"
                  accessibilityLabel="market-retry"
                  style={libraryTouchStyle()}
                  onPress={() => void loadMarket()}
                />
              </If>
            }
          />
        )}
      </If>
      <If when={!marketLoading() && !marketError() && marketItems().length === 0}>
        <StudioEmpty
          accessibilityLabel="market-empty"
          icon="package"
          message={tr("market.emptyTitle")}
          detail={hasMarketFilters() ? tr("market.emptyFiltered") : tr("market.emptyDetail")}
          action={
            <If when={hasMarketFilters()}>
              <Button
                label={tr("common.resetFilter")}
                variant="secondary"
                size="sm"
                pill={false}
                accessibilityLabel="market-empty-reset"
                style={libraryTouchStyle()}
                onPress={() => {
                  setMarketQuery("");
                  setMarketCategory("all");
                }}
              />
            </If>
          }
        />
      </If>
      <If when={marketItems().length > 0 && !marketError()}>
        <View style={{ gap: space.lg, minWidth: 0 }}>
          <GalleryGrid minColumn={280}>
            <Each of={marketItems()} key={item => item.listingId || item.slug}>
              {item => <MarketCard item={item} onRef={node => props.onCardRef(item().slug, node)} />}
            </Each>
          </GalleryGrid>
          <If when={Boolean(marketNextCursor())}>
            <View style={{ alignItems: "center" }}>
              <Button
                label={tr("market.loadMore")}
                variant="ghost"
                size="sm"
                loading={marketLoadingMore()}
                accessibilityLabel="market-load-more"
                onPress={() => void loadMoreMarket()}
              />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

// ── Listing detail ────────────────────────────────────────────────────────────

function RatingRow() {
  const stars = [1, 2, 3, 4, 5];
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.hair, minWidth: 0 }}>
      <Each of={stars}>
        {value => (
          <View
            role="button"
            accessibilityLabel={`market-rate-${value()}`}
            tooltip={resolveTooltip(tr("market.rateTooltip", { value: value() }))}
            hitSlop={touchSlop(28)}
            disabled={marketActionBusy()}
            onPress={() => void rateMarketListing(value())}
            style={{
              width: compactLayout() ? layout.touchTarget : 28,
              height: compactLayout() ? layout.touchTarget : 28,
              borderRadius: radii.sm,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              ...pressTransition(),
            }}
            hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
            activeStyle={tactileActiveStyle(0.92)}
            focusVisibleStyle={focusRingStyle()}
          >
            <MarketGlyph
              shape="star"
              size={16}
              filled={() => (marketDetail()?.myRating ?? 0) >= value()}
              color={() => ((marketDetail()?.myRating ?? 0) >= value() ? stateColor("needs_you") : palette().textMuted)}
            />
          </View>
        )}
      </Each>
      <Text
        accessibilityLabel="market-rating-summary"
        style={{
          marginLeft: space.sm,
          color: palette().textSecondary,
          fontSize: textSize(13),
          fontVariant: ["tabular-nums"],
          lineHeight: textLineHeight(13, 1.4),
        }}
      >
        {tr("market.ratingSummary", {
          average: (marketDetail()?.ratingAverage ?? 0).toFixed(1),
          count: formatCount(marketDetail()?.ratingCount ?? 0),
        })}
      </Text>
    </View>
  );
}

function formatMarketTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  return formatDate(ts < 1e12 ? ts * 1000 : ts);
}

function ReleasesList() {
  const visible = () => {
    const releases = marketDetail()?.releases ?? [];
    return marketReleasesExpanded() ? releases : releases.slice(0, MARKET_RELEASES_COLLAPSED);
  };
  const hidden = () => Math.max(0, (marketDetail()?.releases.length ?? 0) - MARKET_RELEASES_COLLAPSED);
  return (
    <View style={{ gap: 8 }}>
      <InsetGroup accessibilityLabel="market-releases">
        <Each of={visible()} key={release => release.releaseId || String(release.releaseNumber)}>
          {(release, index) => (
            <InsetRow
              first={index() === 0}
              label={`v${release().releaseNumber}`}
              detail={[
                tr("market.minVersion", { version: release().minOpenBitFunVersion }),
                release().publishedAt ? formatMarketTimestamp(release().publishedAt) : "",
              ]
                .filter(Boolean)
                .join(" · ")}
              value={
                release().yanked
                  ? tr("market.yanked")
                  : marketInstalled()?.origin.releaseId === release().releaseId
                    ? tr("market.installedMark")
                    : ""
              }
              accessibilityLabel={`market-release-${release().releaseNumber}`}
            />
          )}
        </Each>
      </InsetGroup>
      <If when={hidden() > 0}>
        <View style={{ alignItems: "flex-start" }}>
          <Button
            label={
              marketReleasesExpanded()
                ? tr("market.releasesCollapse")
                : tr("market.releasesExpand", { count: formatCount(hidden()) })
            }
            variant="ghost"
            size="sm"
            trailingIcon={marketReleasesExpanded() ? "chevron-up" : "chevron-down"}
            accessibilityLabel="market-releases-toggle"
            onPress={() => marketReleasesExpanded.update(value => !value)}
          />
        </View>
      </If>
    </View>
  );
}

function InstallPromptBar() {
  return (
    <If when={marketInstallPrompt()}>
      {prompt => (
        <View accessibilityLabel="market-install-prompt">
          <InlineConfirmBar
            message={
              prompt().kind === "permissions"
                ? tr("market.confirmPermissions", {
                    permissions: prompt().kind === "permissions" ? (prompt() as { detail: string }).detail : "",
                  })
                : tr("market.confirmOverwrite")
            }
            confirmLabel={prompt().kind === "permissions" ? tr("market.allowAndInstall") : tr("market.overwrite")}
            cancelLabel={tr("common.cancel")}
            danger={prompt().kind === "overwrite"}
            onConfirm={() => confirmMarketInstallPrompt()}
            onCancel={() => cancelMarketInstallPrompt()}
          />
        </View>
      )}
    </If>
  );
}

interface MarketManageActions {
  backText?: string;
  onBack: () => void;
  manageButtonRef: (node: ViewRef | null) => void;
  onManage: (appId: string) => void;
}

function MarketListingActions(props: Pick<MarketManageActions, "manageButtonRef" | "onManage">) {
  const blocked = () => marketWorkspaceBlockedReason();
  const openBlocked = () => blocked() || spaceOpenBlockedReason();
  const installed = () => marketInstalled();
  const showInstall = () => Boolean(marketDetail()) && (!installed() || marketCanUpdate());
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
      <If when={showInstall()}>
        <Button
          label={marketCanUpdate() ? tr("market.update") : tr("market.install")}
          variant="primary"
          size="sm"
          pill={false}
          leadingIcon={marketCanUpdate() ? "refresh" : "download"}
          loading={marketInstalling()}
          disabled={Boolean(blocked()) || marketInstalling() || Boolean(marketInstallPrompt())}
          tooltip={blocked() || undefined}
          accessibilityLabel="market-install"
          style={libraryTouchStyle()}
          onPress={() => void installMarketListing()}
        />
      </If>
      <If when={Boolean(installed())}>
        <Button
          label={tr("market.open")}
          variant={marketCanUpdate() ? "secondary" : "primary"}
          size="sm"
          pill={false}
          leadingIcon="play"
          disabled={Boolean(openBlocked()) || marketInstalling()}
          tooltip={openBlocked() || undefined}
          accessibilityLabel="market-open"
          style={libraryTouchStyle()}
          onPress={() => {
            const id = installed()?.appId;
            const detail = marketDetail();
            if (id && detail && !openBlocked()) openInstalledSpace({ id, name: localizedSpace(detail).name });
          }}
        />
      </If>
      <If when={Boolean(marketDetail())}>
        <View
          role="button"
          accessibilityLabel="market-favorite"
          accessibilityState={{ selected: marketDetail()?.isFavorited === true, disabled: marketActionBusy() }}
          tooltip={resolveTooltip(marketDetail()?.isFavorited ? tr("market.unfavorite") : tr("market.favorite"))}
          hitSlop={touchSlop(32)}
          disabled={marketActionBusy()}
          onPress={() => void toggleMarketFavorite()}
          style={{
            boxSizing: "border-box",
            minHeight: compactLayout() ? layout.touchTarget : 32,
            paddingHorizontal: space.md,
            borderRadius: radii.md,
            borderCurve: "continuous",
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs,
            cursor: "pointer",
            borderWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().panelRaised,
            ...pressTransition(),
          }}
          hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover, borderColor: palette().border }}
          activeStyle={tactileActiveStyle(0.96)}
          focusVisibleStyle={focusRingStyle()}
        >
          <MarketGlyph
            shape="heart"
            filled={() => marketDetail()?.isFavorited === true}
            color={() => (marketDetail()?.isFavorited ? stateColor("failed") : palette().textSecondary)}
          />
          <Text
            style={{
              color: palette().textSecondary,
              fontSize: textSize(13),
              fontVariant: ["tabular-nums"],
              lineHeight: textLineHeight(13, 1.3),
            }}
          >
            {formatCount(marketDetail()?.favoriteCount ?? 0)}
          </Text>
        </View>
      </If>
      <If when={spaceInCurrentCatalog(installed()?.appId)}>
        {app => (
          <>
            <SpaceWindowButton appId={app().id} accessibilityLabel="market-open-window" disabled={marketInstalling()} />
            <SpacePinButton appId={app().id} accessibilityLabel="market-pin" />
            <Button
              label={tr("market.manage")}
              variant="secondary"
              size="sm"
              pill={false}
              accessibilityLabel="market-manage"
              buttonRef={props.manageButtonRef}
              disabled={marketInstalling()}
              style={libraryTouchStyle()}
              onPress={() => props.onManage(app().id)}
            />
          </>
        )}
      </If>
      <If when={marketDetail()?.repositoryUrl}>
        {url => (
          <Button
            label={tr("market.repository")}
            variant="secondary"
            size="sm"
            pill={false}
            leadingIcon="external-link"
            accessibilityLabel="market-repository"
            style={libraryTouchStyle()}
            onPress={() => void openRepository(url())}
          />
        )}
      </If>
      <If when={Boolean(installed()) && !marketCanUpdate()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingLeft: space.xs }}>
          <Icon name="check" size={14} color={palette().accent} />
          <Text
            accessibilityLabel="market-detail-installed"
            style={{ color: palette().textSecondary, fontSize: textSize(12), fontWeight: uiFontWeight("500"), lineHeight: textLineHeight(12, 1.3) }}
          >
            {tr("market.installedMark")}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function MarketListingDetails(props: MarketManageActions) {
  const detailLabel = () => {
    const detail = marketDetail();
    return detail?.ownerLogin ? tr("market.by", { owner: detail.ownerLogin }) : "";
  };
  const copy = () => {
    const detail = marketDetail();
    return detail ? localizedSpace(detail) : null;
  };
  return (
    <View
      accessibilityLabel="market-listing"
      style={{ flex: 1, minHeight: 0, flexDirection: "column", backgroundColor: palette().canvas }}
    >
      <LibraryDetailHeader
        showDeviceScope
        backLabel={props.backText ?? tr("spaces.p4.back")}
        backAccessibilityLabel="market-close"
        onBack={props.onBack}
        leading={
          <If when={marketDetail()}>
            {detail => <SpaceIcon icon={detail().icon} color={palette().textSecondary} size={36} />}
          </If>
        }
        title={
          <Text role="header" style={{ ...textStyle("pageTitle"), minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
            {copy()?.name ?? (marketDetailLoading() ? tr("market.loadingListing") : tr("market.catalogTitle"))}
          </Text>
        }
        subtitle={
          <If when={!marketDetailLoading() ? marketDetail() : null}>
            {detail => (
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
                <If when={detailLabel()}>
                  {label => <MutedLine text={label()} />}
                </If>
                <Badge tone="neutral" label={marketCategoryLabel(detail().category)} />
                <Badge tone="neutral" label={tr("market.reviewed")} />
              </View>
            )}
          </If>
        }
        extra={
          <If when={!marketDetailLoading() && Boolean(marketDetail())}>
            <MarketListingActions manageButtonRef={props.manageButtonRef} onManage={props.onManage} />
          </If>
        }
      />

      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ flex: 1, minHeight: 0 }}>
        <StudioBody style={{ ...libraryBodyStyle(), paddingTop: space.xl }}>
          <If when={marketDetailLoading()}>
            <View style={{ padding: space.xxl, alignItems: "center" }}>
              <Spinner size={18} />
            </View>
          </If>
          <If when={!marketDetailLoading() ? marketDetailError() : ""}>
            {error => (
              <FloatingNotice
                tone="danger"
                message={localizeHostError(error())}
                actionLabel={tr("common.retry")}
                onAction={() => {
                  const target = marketDetailTarget();
                  if (target) void openMarketListing(target);
                }}
              />
            )}
          </If>
          <If when={marketSignInRequired()}>
            <InlineBanner
              tone="info"
              accessibilityLabel="market-sign-in"
              message={tr("market.signInToAct")}
              actionLabel={tr("market.signIn")}
              onAction={() => {
                const target = marketDetailTarget();
                openAccountAuthModal({
                  autoStart: true,
                  onSuccess: () => {
                    if (!target || marketDetailTarget() !== target) return;
                    marketSignInRequired.set(false);
                    void refreshMarketListing();
                  },
                });
              }}
              onDismiss={() => marketSignInRequired.set(false)}
            />
          </If>
          <If when={!marketDetailLoading() ? marketDetail() : null}>
            {detail => (
              <View style={{ gap: space.xxl, minWidth: 0 }}>
                <View style={{ gap: space.md, minWidth: 0 }}>
                  <Text style={textStyle("prose")}>{copy()?.description || tr("common.noDescription")}</Text>
                  <If when={marketWorkspaceBlockedReason(detail())}>
                    {reason => <InlineBanner tone="warning" message={reason()} accessibilityLabel="market-remote-blocked" />}
                  </If>
                  <If when={marketInstalled()?.localOverride === true}>
                    <InlineBanner tone="warning" message={tr("market.localOverride")} />
                  </If>
                  <If when={marketInstalledYanked()}>
                    <InlineBanner tone="warning" message={tr("market.installedYanked")} />
                  </If>
                  <InstallPromptBar />
                </View>

                <If when={detail().screenshotHashes.length > 0}>
                  <MarketScreenshots hashes={detail().screenshotHashes} name={copy()?.name ?? detail().name} />
                </If>

                <StudioSection title={tr("spaces.detail.information")}>
                  <InsetGroup>
                    <InsetRow first label={tr("spaces.detail.version")} value={`v${detail().latestRelease}`} />
                    <InsetRow label={tr("market.author")} value={detail().ownerLogin || "—"} />
                    <InsetRow label={tr("market.category")} value={marketCategoryLabel(detail().category)} />
                  </InsetGroup>
                </StudioSection>

                <StudioSection title={tr("market.permissions")}>
                  <If
                    when={marketPermissionLines(detail().permissions).length > 0}
                    else={<BodyText text={tr("market.noPermissions")} secondary />}
                  >
                    <View accessibilityLabel="market-permissions" style={{ gap: space.xs }}>
                      <Each of={marketPermissionLines(detail().permissions)} key="index">
                        {line => <BodyText text={line()} />}
                      </Each>
                    </View>
                  </If>
                </StudioSection>

                <StudioSection title={tr("market.rating")}>
                  <RatingRow />
                </StudioSection>

                <If when={detail().changelog}>
                  {changelog => (
                    <StudioSection title={tr("market.changelog")}>
                      <BodyText text={changelog()} />
                    </StudioSection>
                  )}
                </If>

                <If when={detail().releases.length > 0}>
                  <StudioSection title={tr("market.releases")}>
                    <ReleasesList />
                  </StudioSection>
                </If>

                <If when={Boolean(detail().license || copy()?.tags.length)}>
                  <View style={{ gap: space.xs }}>
                    <If when={detail().license}>
                      {license => <MutedLine text={tr("market.license", { license: license() })} />}
                    </If>
                    <If when={Boolean(copy()?.tags.length)}>
                      <MutedLine text={copy()?.tags.slice(0, 8).join(" · ") ?? ""} />
                    </If>
                  </View>
                </If>
              </View>
            )}
          </If>
        </StudioBody>
      </Scroll>
    </View>
  );
}

async function openRepository(url: string): Promise<void> {
  try {
    await openUrl(url);
  } catch (error) {
    // Opening a browser is the shell's; say so instead of failing silently.
    const message = error instanceof Error ? error.message : String(error);
    pushToast(tr("market.openUrlFailed", { url, error: message }), "error");
  }
}

// ── Submissions ───────────────────────────────────────────────────────────────

function SubmissionRow(props: { item: () => MarketSubmission; first: boolean }) {
  const tone = () => {
    const status = props.item().status;
    if (status === "rejected") return "danger" as const;
    if (status === "published") return "accent" as const;
    return "neutral" as const;
  };
  return (
    <View>
      <InsetRow
        first={props.first}
        leading={<SpaceIcon icon={props.item().icon} color={palette().textMuted} />}
        label={props.item().name}
        detail={[
          `${props.item().slug} · v${props.item().releaseNumber}`,
          props.item().updatedAt ? formatMarketTimestamp(props.item().updatedAt) : "",
        ]
          .filter(Boolean)
          .join(" · ")}
        accessibilityLabel={`submission-${props.item().submissionId}`}
        below={
          <If when={props.item().rejectionReason}>
            {reason => (
              <Text
                style={{
                  color: stateColor("failed"),
                  fontSize: textSize(12),
                  lineHeight: textLineHeight(12, 1.45),
                }}
              >
                {tr("market.submissions.rejection", { reason: reason() })}
              </Text>
            )}
          </If>
        }
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Badge
              tone={tone()}
              label={submissionStatusLabel(props.item().status)}
              accessibilityLabel={`submission-status-${props.item().submissionId}`}
            />
            <If when={canWithdrawSubmission(props.item().status)}>
              <InlineDeleteConfirm
                confirming={confirmingWithdrawId() === props.item().submissionId}
                onConfirmingChange={next =>
                  confirmingWithdrawId.set(next ? props.item().submissionId : null)
                }
                label={tr("market.submissions.withdraw")}
                variant="secondary"
                size="xs"
                pill={false}
                loading={withdrawingSubmissionId() === props.item().submissionId}
                disabled={Boolean(withdrawingSubmissionId())}
                accessibilityLabel={`submission-withdraw-${props.item().submissionId}`}
                confirmAccessibilityLabel={`submission-withdraw-confirm-${props.item().submissionId}`}
                onConfirm={() => void withdrawSubmission(props.item().submissionId)}
              />
            </If>
          </View>
        }
      />
    </View>
  );
}

export function MiniAppSubmissionsView() {
  return (
    <View accessibilityLabel="market-submissions" style={{ gap: space.lg, minWidth: 0 }}>
      <If when={submissionsLoading() && !submissionsLoaded()}>
        <View style={{ padding: space.x3l, alignItems: "center" }}>
          <Spinner size={18} />
        </View>
      </If>
      <If when={submissionsLoaded() && submissionsSignInRequired()}>
        <StudioEmpty
          accessibilityLabel="submissions-sign-in"
          icon="user"
          message={tr("market.submissions.signInTitle")}
          detail={tr("market.submissions.signInDetail")}
          action={
            <Button
              label={tr("market.signIn")}
              variant="primary"
              size="sm"
              pill={false}
              leadingIcon="log-in"
              accessibilityLabel="submissions-sign-in-button"
              style={libraryTouchStyle()}
              onPress={() =>
                openAccountAuthModal({ autoStart: true, onSuccess: () => void loadSubmissions() })
              }
            />
          }
        />
      </If>
      <If when={submissionsLoaded() && !submissionsSignInRequired() ? submissionsError() : ""}>
        {error => (
          <StudioEmpty
            accessibilityLabel="submissions-error"
            icon="warning"
            tone="danger"
            message={tr("market.submissions.loadFailed")}
            detail={localizeHostError(error())}
            action={
              <Button
                label={tr("common.tryAgain")}
                variant="secondary"
                size="sm"
                pill={false}
                leadingIcon="refresh"
                accessibilityLabel="submissions-retry"
                style={libraryTouchStyle()}
                onPress={() => void loadSubmissions()}
              />
            }
          />
        )}
      </If>
      <If
        when={
          submissionsLoaded() && !submissionsSignInRequired() && !submissionsError() && submissions().length === 0
        }
      >
        <StudioEmpty
          accessibilityLabel="submissions-empty"
          icon="inbox"
          message={tr("market.submissions.emptyTitle")}
          detail={tr("market.submissions.emptyDetail")}
        />
      </If>
      <If when={submissions().length > 0}>
        <InsetGroup accessibilityLabel="submissions-list">
          <Each of={submissions()} key={item => item.submissionId}>
            {(item, index) => <SubmissionRow item={item} first={index() === 0} />}
          </Each>
        </InsetGroup>
      </If>
      <MutedLine text={tr("market.submissions.publishNote")} />
    </View>
  );
}

// ── Package import ────────────────────────────────────────────────────────────

export function PackageImportModal() {
  return (
    <ModalDialog
      open={packageImportOpen()}
      title={tr("market.import.title")}
      size="md"
      accessibilityLabel="package-import"
      onClose={() => closePackageImport()}
      onSubmit={() => {
        if (packageImportBusy()) return;
        if (packageInspection()) void importInspectedPackage();
        else if (packageImportPath().trim()) void inspectPackage();
      }}
      footer={
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm }}>
          <Button
            label={tr("common.cancel")}
            variant="ghost"
            size="sm"
            disabled={packageImportBusy()}
            accessibilityLabel="package-import-cancel"
            onPress={() => closePackageImport()}
          />
          <If
            when={Boolean(packageInspection())}
            else={
              <Button
                label={tr("market.import.inspect")}
                variant="primary"
                size="sm"
                pill={false}
                loading={packageImportBusy()}
                disabled={!packageImportPath().trim()}
                accessibilityLabel="package-import-inspect"
                onPress={() => void inspectPackage()}
              />
            }
          >
            <Button
              label={tr("market.import.install")}
              variant="primary"
              size="sm"
              pill={false}
              leadingIcon="download"
              loading={packageImportBusy()}
              accessibilityLabel="package-import-confirm"
              onPress={() => void importInspectedPackage()}
            />
          </If>
        </View>
      }
    >
      <View style={{ gap: space.lg }}>
        <LibraryModalField label={tr("market.import.subtitle")}>
          <InputBox
            size="md"
            variant="soft"
            leadingIcon="package"
            value={packageImportPath()}
            placeholder={tr("market.import.pathPlaceholder")}
            accessibilityLabel="package-import-path"
            onChange={value => setPackageImportPath(value)}
            onSubmit={() => {
              if (packageImportPath().trim() && !packageImportBusy()) void inspectPackage();
            }}
          />
        </LibraryModalField>
        <If when={packageImportError()}>
          {error => <FloatingNotice tone="danger" message={localizeHostError(error())} />}
        </If>
        <If when={packageInspection()}>
          {inspection => (
            <View accessibilityLabel="package-inspection" style={{ gap: space.md }}>
              <LibraryModalDivider />
              <View style={{ gap: space.xs }}>
                <Text
                  style={{
                    color: palette().text,
                    fontSize: textSize(14),
                    fontWeight: uiFontWeight("600"),
                    lineHeight: textLineHeight(14, 1.35),
                  }}
                >
                  {inspection().name}
                </Text>
                <BodyText text={inspection().description || tr("common.noDescription")} secondary />
                <MutedLine text={`sha256 ${inspection().packageSha256.slice(0, 16)}`} mono />
              </View>
              <LibraryModalField label={tr("market.permissions")}>
                <View style={{ gap: space.xs }}>
                  <If
                    when={marketPermissionLines(inspection().permissions).length > 0}
                    else={<BodyText text={tr("market.noPermissions")} secondary />}
                  >
                    <Each of={marketPermissionLines(inspection().permissions)} key="index">
                      {line => <BodyText text={line()} />}
                    </Each>
                  </If>
                  <If when={inspection().added.length > 0}>
                    <MutedLine text={tr("market.import.grants", { permissions: inspection().added.join(", ") })} />
                  </If>
                </View>
              </LibraryModalField>
            </View>
          )}
        </If>
      </View>
    </ModalDialog>
  );
}

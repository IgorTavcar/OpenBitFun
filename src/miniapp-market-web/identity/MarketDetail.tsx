import { cleanup, computed, effect, signal, View, windowSize } from "nsh";
import { Button, CardMedia, Field, Icon, Link, ScrollArea, TextLabel, token } from "@openbitfun/nsh-ui";
import { formatCompactNumber, formatMarketDate } from "../src/format";
import { marketImageUrl } from "../src/marketImages";
import { categoryLabel, localizedListing, permissionRows } from "../src/marketPresentation";
import type { Locale } from "../src/i18n";
import type { MarketListingDetail, Me, MiniAppPermissions } from "../src/types";
import type { MarketAction, MarketFailure } from "./marketContracts";
import {
  AppGlyph, compactMarket, DownloadClient, errorText, MarketActionButton, MarketChip, MarketImage,
  MarketNotice, marketPanel, marketRow, marketWidth, narrowMarket, navigateMarket, requestMarket,
  splitMarket, toMarketFailure, type Translate,
} from "./marketUi";


function PermissionBadge(props: { label: string; denied?: boolean }) {
  return (
    <View style={{ ...marketRow, ...marketPanel(6), alignItems: "flex-start", paddingVertical: 8, paddingHorizontal: 10 }}>
      <View style={{ width: 17, height: 17, borderRadius: 5, justifyContent: "center", alignItems: "center", flexShrink: 0,
        backgroundColor: token(props.denied ? "color.status.danger.surface" : "color.status.success.surface") }}>
        <Icon name={props.denied ? "xmark" : "check-line"} size={11} tone={props.denied ? "danger" : "success"} />
      </View>
      <TextLabel tone="secondary" size={11.5} lineHeight={17.25} style={{ flex: 1 }}>{props.label}</TextLabel>
    </View>
  );
}

export function PermissionCards(props: { permissions: MiniAppPermissions; t: Translate }) {
  return (
    <View role="list" style={{ display: "grid", gridTemplateColumns: narrowMarket() ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 8 }}>
      <Each of={permissionRows(props.permissions, props.t)}>{label => <PermissionBadge label={label()} />}</Each>
      <PermissionBadge label={props.t("permissionNodeUnavailable")} denied />
    </View>
  );
}

function Gallery(props: { app: MarketListingDetail; name: string; t: Translate }) {
  const width = () => splitMarket()
    ? (marketWidth() - Math.min(60, windowSize().width * 0.045)) * 0.54
    : marketWidth();
  return (
    <CardMedia highlight="accent" style={{ ...marketPanel(12), width: width(), height: width() * 9 / 16, flexShrink: 0,
      borderColor: token("color.border.default"),
      backgroundColor: token("color.surface.tertiary"), boxShadow: token("shadow.menu") }}>
      <If when={props.app.screenshotUrls.length > 0} else={<AppGlyph name={props.app.icon} size={52} />}>
        <ScrollArea orientation="horizontal" pagingEnabled scrollbarVisibility="always" style={{ width: "100%", height: "100%" }}>
          <Each of={props.app.screenshotUrls} key={(url, index) => `${url}-${index}`}>
            {(url, index) => <View style={{ width: width() - 2, height: width() * 9 / 16 - 2, flexShrink: 0 }}>
              <MarketImage src={marketImageUrl(url(), narrowMarket() ? "compact-v1" : "large-v1")} original={url()}
                label={`${props.name} ${props.t("screenshotLabel")} ${index() + 1}`} />
            </View>}
          </Each>
        </ScrollArea>
      </If>
    </CardMedia>
  );
}

export function MarketDetail(props: {
  slug: string; t: Translate; locale: Locale; me: Me | null; login: string; webSubmissionsEnabled: boolean;
}) {
  const t = props.t;
  const app = signal<MarketListingDetail | null>(null);
  const failure = signal<MarketFailure | null>(null);
  const actionError = signal<MarketFailure | null>(null);
  const mutating = signal(false);
  const reason = signal("");
  const download = signal("");
  const titleSize = () => compactMarket() ? 24 : Math.max(25, Math.min(34, windowSize().width * 0.03));
  let generation = 0;
  let alive = true;
  cleanup(() => { alive = false; });

  async function load() {
    const current = ++generation;
    try {
      const detail = await requestMarket<MarketListingDetail>({ name: "detail", slug: props.slug });
      if (current !== generation || !alive) return;
      if (detail.error) return failure.set(detail.error);
      app.set(detail.data);
      failure.set(null);
      const link = await requestMarket<string>({ name: "download", slug: props.slug, release: detail.data.latestRelease });
      if (current === generation && alive) download.set(link.data ?? "");
    } catch (error) {
      if (current === generation && alive) failure.set(toMarketFailure(error));
    }
  }

  effect(() => {
    void props.slug;
    void props.me;
    void load();
    cleanup(() => { generation++; });
  });

  async function mutate<T>(action: MarketAction, commit: (result: T) => void | Promise<void>) {
    if (mutating()) return;
    mutating.set(true);
    actionError.set(null);
    const current = generation;
    try {
      const response = await requestMarket<T>(action);
      if (!alive || current !== generation) return;
      if (response.error) actionError.set(response.error);
      else await commit(response.data);
    } catch (error) {
      if (alive && current === generation) actionError.set(toMarketFailure(error));
    } finally {
      if (alive) mutating.set(false);
    }
  }
  const changeRating = (value: number) => {
    if (!props.me) return navigateMarket(props.login);
    const selected = app();
    if (!selected) return;
    void mutate<{ average: number; count: number; myRating?: number }>({
      name: "rate", slug: selected.slug, value: selected.myRating === value ? null : value,
    }, result => app.set({ ...selected, myRating: result.myRating, ratingAverage: result.average, ratingCount: result.count }));
  };
  const toggleFavorite = () => {
    if (!props.me) return navigateMarket(props.login);
    const selected = app();
    if (!selected) return;
    void mutate<{ count: number; isFavorited: boolean }>({ name: "favorite", slug: selected.slug, active: !selected.isFavorited },
      result => app.set({ ...selected, isFavorited: result.isFavorited, favoriteCount: result.count }));
  };
  const isOwner = () => {
    const me = props.me?.user;
    const owner = app()?.owner;
    return !!me && !!owner && (owner.accountId ? owner.accountId === me.accountId : owner.githubId > 0 && owner.githubId === me.githubId);
  };
  const local = computed(() => {
    const selected = app();
    return selected ? localizedListing(selected, props.locale) : undefined;
  });

  return (
    <View style={{ width: marketWidth(), minWidth: 0, alignSelf: "center", paddingTop: compactMarket() ? 28 : 36, paddingBottom: 84 }}>
      <Link href="/miniapp/" onOpen={navigateMarket} style={{ ...marketRow, alignSelf: "flex-start", minHeight: 28,
        paddingHorizontal: 6, borderRadius: 6, marginBottom: 20 }}
        hoverStyle={{ backgroundColor: token("color.surface.tertiary") }}>
        <Icon name="arrow-left" size={14} tone="muted" /><TextLabel tone="muted" size={11.5}>{t("back")}</TextLabel>
      </Link>
      <If when={failure()} else={
        <If when={app()} else={<View accessibilityLiveRegion="polite" style={{ padding: 30 }}><TextLabel tone="muted">{t("loading")}</TextLabel></View>}>
          {listing => {
            const facts = () => [
              { label: t("requires"), value: `v${listing().minOpenBitFunVersion}+` },
              { label: t("downloadsLabel"), value: formatCompactNumber(listing().downloadCount, props.locale) },
              { label: t("favoritesLabel"), value: formatCompactNumber(listing().favoriteCount, props.locale) },
              { label: t("licenseLabel"), value: listing().license.spdxExpression || listing().license.customUrl || t("customLicense") },
            ];
            const update = () => navigateMarket("/miniapp/submit?listingId=" + encodeURIComponent(listing().listingId)
              + "&slug=" + encodeURIComponent(listing().slug) + "&release=" + (listing().latestRelease + 1));
            return <>
              <View style={{ flexDirection: splitMarket() ? "row" : "column-reverse", alignItems: "center",
                gap: Math.max(32, Math.min(60, windowSize().width * 0.045)) }}>
                <View style={{ flex: splitMarket() ? 1 : undefined, minWidth: 0, width: splitMarket() ? undefined : "100%" }}>
                  <View style={{ minHeight: 14 * 1.55, justifyContent: "center" }}>
                    <MarketChip label={categoryLabel(listing().category, t)} />
                  </View>
                  <View style={{ ...marketRow, gap: 10, alignItems: compactMarket() ? "flex-start" : "center", marginVertical: 14 }}>
                    <View style={{ ...marketPanel(), borderColor: token("color.accent.borderSubtle"),
                      backgroundColor: token("color.accent.surface"), width: compactMarket() ? 42 : 50,
                      height: compactMarket() ? 42 : 50, borderRadius: compactMarket() ? 6 : 9,
                      flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                      <AppGlyph name={listing().icon} size={compactMarket() ? 20 : 24} />
                    </View>
                    <View style={{ gap: 5, flex: 1, minWidth: 0 }}>
                      <TextLabel heading={1} size={titleSize()} lineHeight={titleSize() * 1.14} weight={660}
                        style={{ letterSpacing: titleSize() * -0.025 }}>{local()?.name}</TextLabel>
                      <TextLabel tone="muted" size={11.5}>
                        {listing().owner.githubId > 0 ? "@" : ""}{listing().owner.login} / {t("version")} {listing().latestRelease}
                      </TextLabel>
                    </View>
                  </View>
                  <TextLabel size={14} lineHeight={23.5} tone="secondary">{local()?.description}</TextLabel>
                  <View style={{ ...marketRow, flexWrap: "wrap", marginTop: 20 }}>
                    <If when={download()}>{href =>
                      <Link href={href()} onOpen={navigateMarket} style={{ ...marketRow, ...marketPanel(8), minHeight: 36,
                        width: compactMarket() ? "100%" : undefined, justifyContent: "center",
                        paddingHorizontal: 12, backgroundColor: token("color.action.primary.background") }}>
                        <Icon name="download" size={15} tint={token("color.action.primary.content")} />
                        <TextLabel size={12} weight="600" style={{ color: token("color.action.primary.content") }}>{t("install")}</TextLabel>
                      </Link>}
                    </If>
                    <MarketActionButton label={t(listing().isFavorited ? "favorited" : "favorite")} fullWidth={compactMarket()}
                      icon="heart" disabled={mutating()} onPress={toggleFavorite}>
                      <TextLabel tone={listing().isFavorited ? "danger" : "muted"} size={11}>
                        {formatCompactNumber(listing().favoriteCount, props.locale)}
                      </TextLabel>
                    </MarketActionButton>
                    <If when={isOwner() && props.webSubmissionsEnabled}>
                      <MarketActionButton label={t("submitUpdate")} fullWidth={compactMarket()} onPress={update} />
                    </If>
                  </View>
                  <DownloadClient placement="listing" t={t} />
                  <View role="group" accessibilityLabel={t("ratingLabel")} style={{ ...marketRow, marginTop: 14, gap: 1 }}>
                    <Each of={[1, 2, 3, 4, 5]}>
                      {value => (
                        <Button label={`${value()} ${t("stars")}`} variant="quiet" size="sm" disabled={mutating()}
                          style={{ minWidth: 26, minHeight: 26, paddingHorizontal: 0, borderRadius: 5 }}
                          onPress={() => changeRating(value())}>
                          <Icon name="star" size={16} tone={value() <= (listing().myRating ?? 0) ? "warning" : "muted"} />
                        </Button>
                      )}
                    </Each>
                    <TextLabel size={11.5} tone="muted" style={{ marginLeft: 7 }}>
                      {listing().ratingAverage.toFixed(1)} ({listing().ratingCount})
                    </TextLabel>
                  </View>
                  <If when={actionError()}>{error => <MarketNotice message={errorText(error(), t)} />}</If>
                </View>
                <Gallery app={listing()} name={local()?.name ?? listing().name} t={t} />
              </View>
              <View style={{ flexDirection: splitMarket() ? "row" : "column", marginTop: 56,
                gap: splitMarket() ? Math.min(60, windowSize().width * 0.045) : 24 }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <TextLabel heading={2} size={16} weight={650} style={{ marginBottom: 12 }}>{t("permissions")}</TextLabel>
                  <PermissionCards permissions={listing().permissions} t={t} />
                  <TextLabel heading={2} size={16} weight={650} style={{ marginTop: 30, marginBottom: 12 }}>{t("changelog")}</TextLabel>
                  <TextLabel tone="secondary" size={13}>{listing().changelog}</TextLabel>
                </View>
                <View style={{ ...marketPanel(9), width: splitMarket() ? 288 : "100%", maxWidth: 520,
                  padding: 16, alignSelf: "flex-start", boxShadow: token("shadow.sm") }}>
                  <Each of={facts()} key={row => row.label}>
                    {(row, index) => <View style={{ paddingTop: index() ? 9 : 0, paddingBottom: 9, gap: 4,
                      borderBottomWidth: 1, borderColor: token("color.border.subtle") }}>
                      <TextLabel tone="muted" size={10} style={{ letterSpacing: 0.12 }}>{row().label}</TextLabel>
                      <TextLabel size={11.5} weight="600" style={{ fontVariant: ["tabular-nums"] }}>{row().value}</TextLabel>
                    </View>}
                  </Each>
                  <If when={/^https?:\/\//iu.test(listing().repositoryUrl ?? "") ? listing().repositoryUrl : undefined}>
                    {url => <Link href={url()} style={{ ...marketRow, marginTop: 12, gap: 5 }}>
                      <TextLabel tone="accent" size={11.5}>{t("viewSourceRepository")}</TextLabel>
                      <Icon name="external-link" size={13} tone="accent" />
                    </Link>}
                  </If>
                </View>
              </View>
              <View style={{ marginTop: 52, paddingTop: 28, gap: 8, borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
                <TextLabel heading={2} size={16} weight={650}>{t("releases")}</TextLabel>
                <Each of={listing().releases} key={item => item.releaseId}>
                  {item => <View style={{ ...marketRow, ...marketPanel(), flexWrap: "wrap", padding: 11, gap: 12 }}>
                    <TextLabel size={13} weight="600">v{item().releaseNumber}</TextLabel>
                    <TextLabel size={12} tone="muted">{formatMarketDate(item().publishedAt, props.locale)}</TextLabel>
                    <TextLabel size={11} mono tone="muted">{item().packageSha256.slice(0, 12)}</TextLabel>
                    <TextLabel size={12} tone={item().yanked ? "warning" : "secondary"} style={{ flex: 1 }}>
                      {item().yanked ? t("yankedLabel") : item().changelog}
                    </TextLabel>
                    <If when={props.me?.isAdmin && !item().yanked}>
                      <MarketActionButton label={t("yank")} danger disabled={!reason().trim() || mutating()}
                        onPress={() => void mutate({ name: "yank", id: item().releaseId, reason: reason().trim() },
                          async () => { reason.set(""); await load(); })} />
                    </If>
                  </View>}
                </Each>
                <If when={props.me?.isAdmin}>
                  <View style={{ ...marketPanel(), gap: 10, padding: 12 }}>
                    <TextLabel size={13} weight="600">{t("moderationReason")}</TextLabel>
                    <Field label={t("moderationReason")} value={reason()} onChange={reason.set} />
                    <MarketActionButton label={t("unpublish")} danger disabled={!reason().trim() || mutating()}
                      onPress={() => void mutate({ name: "unpublish", id: listing().listingId, reason: reason().trim() },
                        () => navigateMarket("/miniapp/"))} />
                  </View>
                </If>
              </View>
            </>;
          }}
        </If>
      }>
        {error => <MarketNotice message={errorText(error(), t)} />}
      </If>
    </View>
  );
}

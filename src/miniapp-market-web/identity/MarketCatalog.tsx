import { cleanup, computed, effect, Image, signal, View, windowSize } from "nsh";
import { Button, CardMedia, Field, Icon, Link, ScrollArea, Select, TextLabel, token } from "@openbitfun/nsh-ui";
import cover from "./.nsh/market-cover.png";
import { categoryLabel, localizedListing, marketCategories } from "../src/marketPresentation";
import { marketImageUrl } from "../src/marketImages";
import { formatCompactNumber } from "../src/format";
import type { Locale } from "../src/i18n";
import type { CursorPage, MarketConfig, MarketListingSummary, Me } from "../src/types";
import type { MarketFailure, MarketSort } from "./marketContracts";
import {
  AppGlyph, compactMarket, DownloadClient, errorText, MarketActionButton, MarketChip, MarketImage, MarketNotice, marketPanel,
  marketRow, marketWidth, narrowMarket, navigateMarket, requestMarket, splitMarket, toMarketFailure, type Translate,
} from "./marketUi";

function Hero(props: { t: Translate; locale: Locale }) {
  const size = () => compactMarket() ? 28 : narrowMarket() ? Math.max(29, Math.min(40, windowSize().width * 0.06))
    : Math.max(31, Math.min(45, windowSize().width * 0.035));
  const gap = () => narrowMarket() ? 24 : splitMarket() ? Math.min(64, windowSize().width * 0.045) : 30;
  const imageWidth = () => narrowMarket() ? Math.min(620, marketWidth()) : (marketWidth() - gap()) * 0.53;
  const titleWidth = () => props.locale === "en-US" || narrowMarket() ? 520 : Math.min(520, size() * 9.4);
  return (
    <View style={{ flexDirection: narrowMarket() ? "column" : "row", alignItems: narrowMarket() ? "flex-start" : "center",
      paddingTop: narrowMarket() ? 36 : 52, paddingBottom: narrowMarket() ? 28 : 40, gap: gap() }}>
      <View style={{ flex: narrowMarket() ? undefined : 1, width: narrowMarket() ? "100%" : undefined, minWidth: 0, maxWidth: 620 }}>
        <View style={{ ...marketRow, minHeight: 14 * 1.55, gap: 6 }}>
          <Icon name="shield-check" tone="accent" size={15} />
          <TextLabel tone="accent" size={11.5} lineHeight={11.5 * 1.55} weight="600"
            style={{ letterSpacing: 11.5 * 0.006 }}>{props.t("heroEyebrow")}</TextLabel>
        </View>
        <TextLabel heading={1} size={size()} lineHeight={size() * 1.1} weight={660}
          style={{ marginTop: 14, marginBottom: 12, letterSpacing: -size() * 0.03, maxWidth: titleWidth() }}>
          {props.t("headline")}
        </TextLabel>
        <TextLabel tone="secondary" size={compactMarket() ? 13.5 : 14.5} lineHeight={compactMarket() ? 22 : 23.5}
          style={{ maxWidth: 500 }}>{props.t("intro")}</TextLabel>
        <DownloadClient t={props.t} placement="catalog" />
      </View>
      <CardMedia style={{ ...marketPanel(16), width: imageWidth(), height: imageWidth() / 2, flexShrink: 0,
        minWidth: 0, overflow: "hidden", boxShadow: token("shadow.lg") }}>
        <Image src={cover} accessibilityLabel={props.t("heroImageAlt")} accessible fadeDuration={0}
          style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      </CardMedia>
    </View>
  );
}

function AppCard(props: { item: MarketListingSummary; t: Translate; locale: Locale }) {
  const app = () => props.item;
  const local = computed(() => localizedListing(app(), props.locale));
  const counts = () => [
    { label: props.t("ratingLabel"), icon: "star" as const, value: app().ratingAverage.toFixed(1),
      tone: app().ratingAverage > 0 ? "warning" as const : "muted" as const, extra: app().ratingCount },
    { label: props.t("favoritesLabel"), icon: "heart" as const, value: formatCompactNumber(app().favoriteCount, props.locale),
      tone: app().isFavorited ? "danger" as const : "muted" as const },
    { label: props.t("downloadsLabel"), icon: "download" as const, value: formatCompactNumber(app().downloadCount, props.locale),
      tone: "muted" as const },
  ];
  return (
    <Link href={`/miniapp/apps/${app().slug}`} onOpen={navigateMarket}
      label={`${local().name}, ${categoryLabel(app().category, props.t)}`}
      style={{ ...marketPanel(12), minWidth: 0, overflow: "hidden", boxShadow: token("shadow.sm") }}
      hoverStyle={{ borderColor: token("color.border.default"), boxShadow: token("shadow.menu"), transform: "translateY(-2px)" }}>
      <CardMedia style={{ aspectRatio: 16 / 9, minHeight: 0,
        borderBottomWidth: 1, borderColor: token("color.border.subtle"), backgroundColor: token("color.surface.tertiary") }}>
        <MarketImage src={marketImageUrl(app().screenshotUrls[0] ?? "", "compact-v1")} original={app().screenshotUrls[0]}
          label={local().name} fallback={
            <View style={{ ...marketPanel(), width: 52, height: 52, alignItems: "center", justifyContent: "center",
              borderColor: token("color.accent.borderSubtle") }}>
              <AppGlyph name={app().icon} size={24} />
            </View>
          } />
      </CardMedia>
      <View style={{ flex: 1, paddingHorizontal: 13, paddingTop: 12, paddingBottom: 13 }}>
        <View style={{ ...marketRow, justifyContent: "space-between", marginBottom: 10 }}>
          <MarketChip label={categoryLabel(app().category, props.t)} />
          <TextLabel size={10} mono tone="muted" style={{ paddingHorizontal: 5, paddingVertical: 1,
            borderRadius: 4, backgroundColor: token("color.surface.tertiary") }}>v{app().latestRelease}</TextLabel>
        </View>
        <View style={{ ...marketRow, gap: 10 }}>
          <View style={{ ...marketPanel(6), width: 32, height: 32, flexShrink: 0, alignItems: "center", justifyContent: "center",
            backgroundColor: token("color.surface.tertiary") }}>
            <AppGlyph name={app().icon} size={17} />
          </View>
          <View style={{ gap: 2, minWidth: 0, flex: 1 }}>
            <TextLabel heading={2} size={14} lineHeight={18.2} weight={640}
              style={{ letterSpacing: -0.168, numberOfLines: 1, textOverflow: "ellipsis" }}>{local().name}</TextLabel>
            <TextLabel size={10.5} tone="muted" style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>
              {props.t("by")} {app().owner.githubId > 0 ? `@${app().owner.login}` : app().owner.login}
            </TextLabel>
          </View>
        </View>
        <TextLabel tone="secondary" size={12.5} lineHeight={19} style={{ flexGrow: 1, marginTop: 10, marginBottom: 13,
          numberOfLines: 2, textOverflow: "ellipsis" }}>{local().description}</TextLabel>
        <View style={{ ...marketRow, gap: 11, paddingTop: 10, borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
          <Each of={counts()} key={item => item.label}>
            {count => <View role="group" accessibilityLabel={`${count().label}: ${count().value}`} style={{ ...marketRow, gap: 4 }}>
              <Icon name={count().icon} size={13} tone={count().tone} />
              <TextLabel size={11} tone="muted" style={{ fontVariant: ["tabular-nums"] }}>{count().value}</TextLabel>
              <If when={count().extra !== undefined}><TextLabel size={10} tone="muted">{count().extra}</TextLabel></If>
            </View>}
          </Each>
          <View style={{ flex: 1 }} />
          <Icon name="arrow-right" tone="muted" size={14} />
        </View>
      </View>
    </Link>
  );
}

function Skeleton() {
  const fill = () => token("color.surface.tertiary");
  return (
    <View accessibilityElementsHidden style={{ ...marketPanel(12), overflow: "hidden" }}>
      <View style={{ aspectRatio: 16 / 9, backgroundColor: fill() }} />
      <View style={{ padding: 13, gap: 9 }}>
        <Each of={[70, 160, 220, 145, 110]}>{width =>
          <View style={{ minHeight: 9, maxWidth: "100%", width: width(), borderRadius: 4, backgroundColor: fill() }} />}
        </Each>
      </View>
    </View>
  );
}

export function MarketCatalog(props: { t: Translate; locale: Locale; config: MarketConfig | null; me: Me | null }) {
  const t = props.t;
  const query = signal("");
  const category = signal("");
  const sort = signal<MarketSort>("newest");
  const cursor = signal<string | undefined>(undefined);
  const listing = signal<MarketListingSummary[]>([]);
  const loading = signal(true);
  const failure = signal<MarketFailure | null>(null);
  const columns = () => Math.max(1, Math.floor((marketWidth() + 14) / 282));
  const labelSize = () => Math.max(20, Math.min(25, windowSize().width * 0.02));
  let requestId = 0;

  async function load(options: { query: string; category: string; sort: MarketSort }, next?: string) {
    const current = ++requestId;
    loading.set(true);
    failure.set(null);
    try {
      const page = await requestMarket<CursorPage<MarketListingSummary>>({ name: "list", ...options, cursor: next });
      if (current !== requestId) return;
      if (page.error) throw page.error;
      listing.update(rows => next ? [...rows, ...page.data.items] : page.data.items);
      cursor.set(page.data.nextCursor);
    } catch (error) {
      if (current !== requestId) return;
      failure.set(error && typeof error === "object" && "code" in error ? error as MarketFailure : toMarketFailure(error));
      if (!next) listing.set([]);
    } finally {
      if (current === requestId) loading.set(false);
    }
  }

  const filters = () => ({ query: query(), category: category(), sort: sort() });
  effect(() => {
    const selected = filters();
    void props.me;
    failure.set(null);
    cursor.set(undefined);
    loading.set(true);
    const timer = setTimeout(() => void load(selected), 220);
    cleanup(() => { requestId++; clearTimeout(timer); });
  });
  const categories = () => ["", ...(props.config?.categories ?? marketCategories)];
  const trust = [
    { icon: "file-code" as const, label: "trustSource" },
    { icon: "fingerprint" as const, label: "trustHash" },
    { icon: "lock-keyhole" as const, label: "trustPermissions" },
  ] as const;
  const sortOptions = () => [
    { value: "newest", title: t("newest") }, { value: "downloads", title: t("downloads") }, { value: "rating", title: t("rating") },
  ] satisfies Array<{ value: MarketSort; title: string }>;
  function CategoryItems() {
    return (
      <Each of={categories()} key={value => value}>
        {value => {
          const name = () => value() ? categoryLabel(value(), t) : t("allCategories");
          const active = () => value() === category();
          return (
            <Button label={name()} selected={active()} onPress={() => category.set(value())} size="sm" variant="quiet"
              style={{ ...marketPanel(100), height: 27, borderColor: "transparent", paddingHorizontal: 10, flexShrink: 0,
                backgroundColor: active() ? token("color.accent.default") : "transparent" }}>
              <If when={!value()}><Icon name="package" size={13}
                tint={active() ? token("color.content.inverse") : token("color.content.muted")} /></If>
              <TextLabel size={11.5} style={{ color: token(active() ? "color.content.inverse" : "color.content.muted") }}>{name()}</TextLabel>
            </Button>
          );
        }}
      </Each>
    );
  }
  return (
    <View style={{ width: marketWidth(), alignSelf: "center", minWidth: 0 }}>
      <Hero t={t} locale={props.locale} />
      <View accessibilityLabel={t("marketSafety")} role="group" style={{ flexDirection: narrowMarket() ? "column" : "row",
        borderTopWidth: 1, borderBottomWidth: 1, borderColor: token("color.border.subtle") }}>
        <Each of={trust}>
          {(item, index) => <View style={{ ...marketRow, flex: narrowMarket() ? undefined : 1, justifyContent: narrowMarket() ? "flex-start" : "center",
            paddingVertical: 15, paddingHorizontal: 14,
            borderLeftWidth: index() && !narrowMarket() ? 1 : 0, borderTopWidth: index() && narrowMarket() ? 1 : 0,
            borderColor: token("color.border.subtle") }}>
            <Icon name={item().icon} size={18} tone="accent" />
            <TextLabel tone="secondary" size={12.5} style={{ textAlign: "center", flexShrink: 1 }}>{t(item().label)}</TextLabel>
          </View>}
        </Each>
      </View>
      <View style={{ paddingTop: narrowMarket() ? 40 : 52, paddingBottom: 84 }}>
        <View style={{ ...marketRow, alignItems: compactMarket() ? "flex-start" : "flex-end",
          flexDirection: compactMarket() ? "column" : "row", justifyContent: "space-between", marginBottom: 18 }}>
          <View style={{ minWidth: 0, flexShrink: 1, gap: 5 }}>
            <TextLabel heading={2} size={labelSize()} weight={660} style={{ letterSpacing: labelSize() * -0.022 }}>{t("discover")}</TextLabel>
            <TextLabel size={12.5} tone="muted">{t("catalogIntro")}</TextLabel>
          </View>
          <If when={!loading() && !failure()}>
            <TextLabel size={11.5} tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {listing().length} {t(listing().length === 1 ? "reviewedApp" : "reviewedApps")}
            </TextLabel>
          </If>
        </View>
        <View style={{ flexDirection: narrowMarket() ? "column" : "row", gap: 10 }}>
          <Field label={t("search")} placeholder={t("search")} value={query()} onChange={query.set} testID="market-query"
            prefix={<Icon name="search" size={15} tone="muted" />}
            style={{ ...marketPanel(6), flex: narrowMarket() ? undefined : 1, minHeight: 36, boxShadow: token("shadow.sm") }}
            inputStyle={{ fontSize: 13 }} />
          <Select items={sortOptions()} value={sort()} onChange={sort.set} label={t("sortLabel")} compact
            prefix={<Icon name="sliders" size={15} tone="muted" />}
            style={{ ...marketPanel(6), minWidth: 168, paddingHorizontal: 11, boxShadow: token("shadow.sm") }} />
        </View>
        <If when={narrowMarket()} else={
          <View style={{ ...marketRow, marginTop: 11, marginBottom: 20, flexWrap: "wrap", gap: 5 }}>
            <CategoryItems />
          </View>
        }>
          <ScrollArea orientation="horizontal" scrollbarVisibility="hidden" style={{ marginTop: 11, marginBottom: 20, height: 37 }}
            contentStyle={{ ...marketRow, gap: 5 }}><CategoryItems /></ScrollArea>
        </If>
        <If when={failure()}>
          {error => <MarketNotice message={errorText(error(), t)} />}
        </If>
        <If when={!listing().length && !loading() && !failure()}>
          <View style={{ ...marketPanel(12), alignItems: "center", justifyContent: "center", padding: 32, gap: 10 }}>
            <Icon name="package" size={24} tone="muted" />
            <TextLabel>{t("empty")}</TextLabel>
            <If when={props.config?.webSubmissionsEnabled} else={<TextLabel size={12} tone="muted">{t("desktopSubmissionHint")}</TextLabel>}>
              <MarketActionButton label={t("submit")} onPress={() => navigateMarket("/miniapp/submit")} />
            </If>
          </View>
        </If>
        <View accessibilityState={{ busy: loading() }} style={{ display: "grid", minWidth: 0, gap: 14,
          gridTemplateColumns: `repeat(${columns()}, minmax(0, 1fr))` }}>
          <Each of={listing()} key={item => item.listingId}>
            {item => <AppCard item={item()} locale={props.locale} t={t} />}
          </Each>
          <If when={loading() && !listing().length}>
            <Each of={[0, 1, 2, 3, 4, 5]}>{() => <Skeleton />}</Each>
          </If>
        </View>
        <If when={cursor()}>
          <View style={{ alignItems: "center", marginTop: 24 }}>
            <MarketActionButton label={t("loadMore")} disabled={loading()}
              onPress={() => { if (!loading()) void load(filters(), cursor()); }} />
          </View>
        </If>
      </View>
    </View>
  );
}

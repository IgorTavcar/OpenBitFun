import { cleanup, effect, signal, View } from "nsh";
import { Button, Icon, Link, ScrollArea, Select, TextLabel, token } from "@openbitfun/nsh-ui";
import type { Locale } from "../src/i18n";
import { OPENBITFUN_HOME_URL } from "../src/links";
import type { Theme } from "../src/theme";
import type { MarketConfig, Me } from "../src/types";
import { MarketCatalog } from "./MarketCatalog";
import { MarketDetail } from "./MarketDetail";
import { MarketSubmit, MarketSubmissions, PublisherAuthGate, PublisherLoading } from "./MarketPublisher";
import { MarketReview } from "./MarketReview";
import type { MarketPage } from "./marketContracts";
import {
  compactMarket, MarketActionButton, MarketImage, marketLocales, marketPanel, marketRow, marketWidth, narrowMarket, splitMarket,
  navigateMarket, requestMarket, type Translate,
} from "./marketUi";

function MarketHeader(props: {
  t: Translate; locale: Locale; theme: Theme; setLocale: (locale: Locale) => void; setTheme: (theme: Theme) => void;
  page: MarketPage;
  config: MarketConfig | null; me: Me | null; login: string; onLogout: () => void;
}) {
  const t = props.t;
  const destinations = () => [
    { href: "/miniapp/", label: t("discover"), active: props.page.kind === "catalog" || props.page.kind === "listing" },
    ...(props.config?.webSubmissionsEnabled ? [{ href: "/miniapp/submit", label: t("submit"), active: props.page.kind === "submit" }] : []),
    ...(props.me ? [{ href: "/miniapp/submissions", label: t("submissions"), active: props.page.kind === "submissions" }] : []),
    ...(props.me?.isAdmin ? [{ href: "/miniapp/admin", label: t("admin"), active: props.page.kind === "admin" }] : []),
  ];
  const profile = () => props.me?.email ?? (props.me?.user.login ? "@" + props.me.user.login : "");
  const shortLocale = () => props.locale === "en-US" ? "EN" : props.locale === "zh-CN" ? "简" : "繁";
  const control = () => ({ ...marketPanel(6), minHeight: 30, alignSelf: "center" as const });
  return (
    <View style={{ position: "sticky", top: 0, zIndex: 40, alignItems: "center", borderBottomWidth: 1,
      borderColor: token("color.border.subtle"), backdropFilter: "blur(16px) saturate(130%)",
      backgroundColor: `color-mix(in srgb, ${token("color.surface.canvas")} 80%, transparent)` }}>
      <View style={{ display: "grid", gridTemplateColumns: narrowMarket() ? "minmax(0, 1fr) auto"
        : splitMarket() ? "minmax(190px, 1fr) auto minmax(190px, 1fr)" : "auto minmax(0, 1fr) auto",
        alignItems: "center", width: narrowMarket() ? marketWidth() + 4 : marketWidth(),
        minHeight: narrowMarket() ? 88 : 54, rowGap: narrowMarket() ? 5 : 20, columnGap: narrowMarket() ? 10 : 20,
        paddingVertical: narrowMarket() ? 6 : 0 }}>
          <Link href="/miniapp/" onOpen={navigateMarket} label={t("market")}
            style={{ ...marketRow, gap: 10, flexShrink: 0, minWidth: 0, justifySelf: "start" }}>
            <View style={{ ...marketPanel(6), width: 28, height: 28, alignItems: "center", justifyContent: "center",
              boxShadow: token("shadow.sm") }}><Icon name="scan-box" size={19} strokeWidth={1.7} /></View>
            <View style={{ flexShrink: 1, gap: 1 }}>
              <TextLabel size={13} lineHeight={15.6} weight={650}>OpenBitFun</TextLabel>
              <If when={splitMarket()}><TextLabel size={10.5} lineHeight={12.6} tone="muted">{t("market")}</TextLabel></If>
            </View>
          </Link>
          <View role="navigation" accessibilityLabel={t("navigationLabel")}
            style={{ minWidth: 0, gridRow: narrowMarket() ? 2 : 1, gridColumn: narrowMarket() ? "1/-1" : 2 }}>
            <ScrollArea orientation="horizontal" scrollbarVisibility="hidden" style={{ height: 29 }}
              contentStyle={{ ...marketRow, gap: 2, justifyContent: narrowMarket() ? "flex-start" : "center" }}>
              <Each of={destinations()} key={item => item.href}>
                {item => (
                  <Link href={item().href} onOpen={navigateMarket} current={item().active}
                    style={{ minHeight: 29, paddingHorizontal: 10, borderRadius: 6, justifyContent: "center", flexShrink: 0,
                      backgroundColor: item().active ? token("color.accent.surface") : "transparent" }}
                    hoverStyle={{ backgroundColor: token("color.surface.tertiary") }}>
                    <TextLabel tone={item().active ? "accent" : "muted"} size={12.5} weight={item().active ? "600" : "400"}>{item().label}</TextLabel>
                  </Link>
                )}
              </Each>
            </ScrollArea>
          </View>
          <View style={{ ...marketRow, gap: 6, justifyContent: "flex-end", gridRow: 1, gridColumn: narrowMarket() ? 2 : 3 }}>
            <Select items={marketLocales} value={props.locale} label={t("changeLanguage")} onChange={props.setLocale}
              compact iconOnly={compactMarket()} selectedLabel={shortLocale()}
              style={{ ...control(), paddingHorizontal: compactMarket() ? 0 : 8, minWidth: 30 }}
              prefix={<Icon name="globe" size={16} tone="muted" />} />
            <Button variant="quiet" size="sm" label={t(props.theme === "dark" ? "switchToLight" : "switchToDark")}
              onPress={() => props.setTheme(props.theme === "dark" ? "light" : "dark")}
              style={{ ...control(), width: 30, paddingHorizontal: 0 }}>
              <Icon name={props.theme === "dark" ? "sun" : "moon"} size={16} tone="secondary" />
            </Button>
            <If when={props.me} else={
              <MarketActionButton label={t("signIn")} primary icon="github"
                style={{ height: 30, paddingHorizontal: 11, borderRadius: 6 }}
                disabled={!props.login || (props.config?.githubAuthConfigured || props.config?.emailAuthConfigured) === false}
                onPress={() => navigateMarket(props.login)} />
            }>
              {me => <View style={{ ...marketRow, gap: 4 }}>
                <View style={{ ...marketPanel(50), width: 24, height: 24, overflow: "hidden",
                  justifyContent: "center", alignItems: "center" }}>
                  <MarketImage src={me().user.avatarUrl} label={profile()}
                    fallback={<TextLabel tone="muted" weight="600" size={11}>{profile().replace(/^@/u, "").charAt(0).toUpperCase()}</TextLabel>} />
                </View>
                <If when={!compactMarket()}><TextLabel tone="secondary" size={12} style={{ maxWidth: 130,
                  numberOfLines: 1, textOverflow: "ellipsis" }}>{profile()}</TextLabel></If>
                <Button label={t("signOut")} variant="quiet" size="sm" onPress={props.onLogout}>
                  <Icon name="log-out" size={16} tone="muted" />
                </Button>
              </View>}
            </If>
          </View>
      </View>
    </View>
  );
}

function MarketScreen(props: {
  page: MarketPage; config: MarketConfig | null; me: Me | null; login: string; configResolved: boolean; authResolved: boolean;
  t: Translate; locale: Locale;
}) {
  const page = props.page;
  const enabled = () => props.config?.webSubmissionsEnabled === true;
  switch (page.kind) {
    case "catalog": return <MarketCatalog t={props.t} locale={props.locale} config={props.config} me={props.me} />;
    case "listing": return <MarketDetail t={props.t} locale={props.locale} slug={page.slug} me={props.me} login={props.login}
      webSubmissionsEnabled={enabled()} />;
    case "submit": return <MarketSubmit t={props.t} page={page} me={props.me} login={props.login} enabled={enabled()}
      configResolved={props.configResolved} authResolved={props.authResolved} />;
    default: return (
      <If when={props.authResolved} else={<PublisherLoading t={props.t} />}>
        <If when={props.me} else={<PublisherAuthGate t={props.t} login={props.login} />}>
          {signedIn => page.kind === "admin" ? <MarketReview t={props.t} locale={props.locale} me={signedIn()} />
            : <MarketSubmissions t={props.t} enabled={enabled()} me={signedIn()} />}
        </If>
      </If>
    );
  }
}

export function Market(props: {
  page: MarketPage; t: Translate; locale: Locale; theme: Theme; setLocale: (locale: Locale) => void; setTheme: (theme: Theme) => void;
}) {
  const config = signal<MarketConfig | null>(null);
  const me = signal<Me | null>(null);
  const login = signal("");
  const configResolved = signal(false);
  const authResolved = signal(false);
  let alive = true;
  cleanup(() => { alive = false; });
  void requestMarket<MarketConfig>({name: "config"})
    .then(result => { if (alive && result.data) config.set(result.data); }, () => {})
    .finally(() => { if (alive) configResolved.set(true); });
  void requestMarket<Me | null>({name: "me"})
    .then(result => { if (alive && result.data) me.set(result.data); }, () => {})
    .finally(() => { if (alive) authResolved.set(true); });
  effect(() => {
    void props.locale;
    let active = true;
    cleanup(() => { active = false; });
    void requestMarket<{ login: string }>({ name: "links" })
      .then(result => { if (active && result.data) login.set(result.data.login); }, () => {});
  });
  async function logout() {
    const response = await requestMarket<null>({ name: "logout" });
    if (!response.error) navigateMarket("/miniapp/");
  }
  return (
    <ScrollArea style={{ flex: 1 }} contentStyle={{ minHeight: "100%" }}>
      <MarketHeader t={props.t} locale={props.locale} theme={props.theme} setLocale={props.setLocale} setTheme={props.setTheme}
        config={config()} me={me()} page={props.page} login={login()} onLogout={() => void logout()} />
      <View style={{ flexGrow: 1 }}>
        <MarketScreen page={props.page} t={props.t} locale={props.locale} config={config()} me={me()} login={login()}
          configResolved={configResolved()} authResolved={authResolved()} />
      </View>
      <View style={{ width: marketWidth(), alignSelf: "center", ...marketRow, justifyContent: "space-between",
        flexWrap: "wrap", paddingVertical: 18, borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
        <View style={marketRow}><Icon name="package" size={18} tone="accent" />
          <TextLabel size={12} tone="secondary">OpenBitFun MiniApp Market</TextLabel></View>
        <Link href={OPENBITFUN_HOME_URL} style={marketRow}>
          <TextLabel size={12} tone="secondary">{props.t("openbitfunHome")}</TextLabel>
          <Icon name="external-link" size={14} tone="muted" />
        </Link>
      </View>
    </ScrollArea>
  );
}

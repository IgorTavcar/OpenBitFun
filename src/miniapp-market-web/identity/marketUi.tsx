import { host, Image, signal, View, windowSize, type JSX, type ViewStyle } from "nsh";
import { Alert, Button, cardFrameStyle, Icon, Link, miniAppIconPaths, StatusPill, TextLabel, token, type LibraryIconName } from "@openbitfun/nsh-ui";
import type { Locale, MessageKey } from "../src/i18n";
import { OPENBITFUN_DOWNLOAD_URL } from "../src/links";
import type { MarketAction, MarketFailure, MarketResponse } from "./marketContracts";

export type Translate = (key: MessageKey) => string;
export const narrowMarket = () => windowSize().width <= 800;
export const compactMarket = () => windowSize().width <= 560;
export const splitMarket = () => windowSize().width > 1040;
export const marketWidth = () => Math.min(1160, windowSize().width - (narrowMarket() ? 28 : 40));
export const marketRow = { flexDirection: "row", alignItems: "center", gap: 8 } satisfies ViewStyle;
export const marketPanel = (radius = 9) => cardFrameStyle({ radius, surface: "panel" });

export function requestMarket<T>(market: MarketAction) {
  return host.call<MarketResponse<T>>("market.call", { market },
    market.name === "selection" || market.name === "submit" ? { timeout: 0 } : undefined);
}

export function navigateMarket(href: string) {
  void requestMarket<null>({ name: "navigate", href });
}

export function errorText(error: MarketFailure, t: Translate) {
  switch (error.code) {
    case "market_not_public": return t("marketNotPublic");
    case "oauth_not_configured": return t("oauthNotConfigured");
    case "unauthorized": return t("signInRequired");
    case "missing_review_bundle": return t("choosePackageAndScreenshot");
    default: return error.message || t("authWorking");
  }
}

export function toMarketFailure(error: unknown): MarketFailure {
  return { code: "", message: error instanceof Error ? error.message : String(error) };
}

export function MarketNotice(props: { message: string; tone?: "danger" | "success" }) {
  const tone = () => props.tone ?? "danger";
  return <Alert tone={tone()} style={{ gap: 8, marginVertical: 12, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 6 }}>
    <TextLabel tone={tone()} size={11.5} lineHeight={17.8}>{props.message}</TextLabel>
  </Alert>;
}

export function MarketChip(props: { label: string }) {
  return <StatusPill label={props.label} tone="accent" />;
}

export function MarketImage(props: { src: string; original?: string; label: string; fit?: "cover" | "contain"; fallback?: JSX.Element }) {
  const broken = signal("");
  const failedOn = signal("");
  const source = () => failedOn() === props.src ? props.original : props.src;
  return (
    <If when={source() && broken() !== source()} else={props.fallback}>
      <Image src={source()} accessibilityLabel={props.label} accessible fadeDuration={0}
        onError={() => {
          if (props.original && source() !== props.original) failedOn.set(props.src);
          else broken.set(source() ?? "");
        }} style={{ width: "100%", height: "100%", objectFit: props.fit ?? "cover" }} />
    </If>
  );
}

export function AppGlyph(props: { name: string; size: number }) {
  return <Icon paths={miniAppIconPaths(props.name) ?? miniAppIconPaths("Box")}
    size={props.size} tone="accent" strokeWidth={1.5} />;
}

export function MarketActionButton(props: {
  label: string; onPress: () => void; disabled?: boolean; primary?: boolean; danger?: boolean; fullWidth?: boolean;
  icon?: LibraryIconName; children?: JSX.Element; style?: ViewStyle;
}) {
  return <Button label={props.label} onPress={props.onPress} disabled={props.disabled} size="sm"
    variant={props.primary ? "primary" : props.danger ? "fill" : "outline"}
    pill={false} tone={props.danger ? "danger" : "neutral"} fullWidth={props.fullWidth}
    leadingIcon={props.icon} trailing={props.children} style={props.style} />;
}

export function DownloadClient(props: { t: Translate; placement: "catalog" | "listing" }) {
  return (
    <Link href={OPENBITFUN_DOWNLOAD_URL} style={{
      ...marketPanel(12), marginTop: props.placement === "listing" ? 16 : 22, flexDirection: "row", gap: 12,
      paddingHorizontal: 15, paddingVertical: 13, maxWidth: "100%",
      borderColor: `color-mix(in srgb, ${token("color.accent.default")} 28%, transparent)`,
      backgroundColor: `color-mix(in srgb, ${token("color.accent.default")} 10%, transparent)`,
    }} hoverStyle={{ borderColor: token("color.accent.border") }}>
      <View style={{ width: 32, height: 32, borderRadius: 6, flexShrink: 0,
        justifyContent: "center", alignItems: "center", backgroundColor: token("color.accent.default") }}>
        <Icon name="download" size={17} tint={token("color.content.inverse")} />
      </View>
      <View style={{ gap: 4, minWidth: 0, flex: 1 }}>
        <TextLabel size={13} weight={640}>{props.t("getOpenBitFunTitle")}</TextLabel>
        <TextLabel size={12} tone="secondary">
          {props.t(props.placement === "listing" ? "getOpenBitFunListingNote" : "getOpenBitFunCatalogNote")}
        </TextLabel>
        <View style={{ ...marketRow, gap: 5, marginTop: 2 }}>
          <TextLabel size={12.5} tone="secondary" weight={620}>{props.t("getOpenBitFunAction")}</TextLabel>
          <Icon name="arrow-right" size={14} tone="secondary" />
        </View>
      </View>
    </Link>
  );
}

export const marketLocales: ReadonlyArray<{ value: Locale; title: string }> = [
  { value: "en-US", title: "English" }, { value: "zh-CN", title: "简体中文" }, { value: "zh-TW", title: "繁體中文" },
];

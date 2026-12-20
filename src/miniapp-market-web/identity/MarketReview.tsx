import { cleanup, effect, signal, View } from "nsh";
import { Button, Field, Icon, Link, ScrollArea, TabGroup, TextLabel, token } from "@openbitfun/nsh-ui";
import { formatMarketDateTime } from "../src/format";
import type { Locale } from "../src/i18n";
import { marketImageUrl } from "../src/marketImages";
import type { AdminSubmission, AdminSubmissionDetail, CursorPage, MarketUser, Me } from "../src/types";
import type { MarketFailure } from "./marketContracts";
import { PermissionCards } from "./MarketDetail";
import { publisher, PublisherTitle, SubmissionBadge } from "./MarketPublisher";
import {
  AppGlyph, errorText, MarketActionButton, MarketImage, MarketNotice, marketPanel, marketRow,
  narrowMarket, requestMarket, splitMarket, toMarketFailure, type Translate,
} from "./marketUi";

function submitterLabel(user: MarketUser | undefined) {
  return user ? (user.githubId > 0 ? "@" : "") + user.login : "—";
}

export function MarketReview(props: { t: Translate; me: Me; locale: Locale }) {
  const t = props.t;
  const queue = signal<AdminSubmission[]>([]);
  const evidence = signal<AdminSubmissionDetail | null>(null);
  const file = signal("");
  const mode = signal<"current" | "diff">("current");
  const reason = signal("");
  const busy = signal(false);
  const failure = signal<MarketFailure | null>(null);
  let version = 0;
  let mounted = true;
  cleanup(() => { mounted = false; });

  async function load() {
    const request = ++version;
    failure.set(null);
    try {
      const result = await requestMarket<CursorPage<AdminSubmission>>({ name: "queue" });
      if (!mounted || version !== request) return;
      if (result.error) failure.set(result.error);
      else queue.set(result.data.items);
    } catch (error) {
      if (mounted && version === request) failure.set(toMarketFailure(error));
    }
  }

  effect(() => {
    void props.me;
    if (props.me.isAdmin) void load();
    cleanup(() => { version++; });
  });

  async function open(id: string) {
    if (busy()) return;
    const request = ++version;
    failure.set(null);
    try {
      const result = await requestMarket<AdminSubmissionDetail>({ name: "evidence", id });
      if (!mounted || version !== request) return;
      if (result.error) failure.set(result.error);
      else {
        evidence.set(result.data);
        file.set(Object.keys(result.data.sourceFiles)[0] || "meta.json");
        mode.set("current");
      }
    } catch (error) {
      if (mounted && version === request) failure.set(toMarketFailure(error));
    }
  }

  async function review(decision: "approve" | "reject") {
    const selected = evidence();
    if (!selected || busy() || (decision === "reject" && !reason().trim())) return;
    busy.set(true);
    failure.set(null);
    try {
      const result = await requestMarket({
        name: "review", id: selected.submission.submissionId, decision,
        reason: decision === "reject" ? reason() : undefined,
      });
      if (!mounted) return;
      if (result.error) failure.set(result.error);
      else {
        evidence.set(null);
        if (decision === "reject") reason.set("");
        await load();
      }
    } catch (error) {
      if (mounted) failure.set(toMarketFailure(error));
    } finally {
      if (mounted) busy.set(false);
    }
  }

  const date = (timestamp?: number) => timestamp == null ? "—" : formatMarketDateTime(timestamp, props.locale);
  const panelBorder = () => ({ borderColor: token("color.border.subtle"),
    borderRightWidth: splitMarket() ? 1 : 0, borderBottomWidth: splitMarket() ? 0 : 1 });
  return (
    <View style={publisher(1160)}>
      <If when={props.me.isAdmin} else={<MarketNotice message={t("administratorRequired")} />}>
        <PublisherTitle eyebrow={t("adminEyebrow")} title={t("reviewQueue")} />
        <If when={failure()}>{error => <MarketNotice message={errorText(error(), t)} />}</If>
        <View style={{ ...marketPanel(12), flexDirection: splitMarket() ? "row" : "column", minHeight: 560, overflow: "hidden" }}>
          <View style={{ ...panelBorder(), width: splitMarket() ? 288 : "100%", flexShrink: 0, padding: 8, gap: 6,
            backgroundColor: token("color.surface.tertiary") }}>
            <Each of={queue()} key={item => item.submissionId}>
              {item => {
                const selected = () => item().submissionId === evidence()?.submission.submissionId;
                return <Button label={item().name} selected={selected()} fullWidth pill={false} variant="quiet"
                  disabled={busy()} onPress={() => void open(item().submissionId)}
                  contentStyle={{ width: "100%", justifyContent: "flex-start", gap: 8 }}
                  style={{ height: "auto", padding: 8, borderRadius: 6,
                    borderColor: selected() ? token("color.accent.borderSubtle") : "transparent",
                    backgroundColor: selected() ? token("color.accent.surface") : "transparent" }}
                  hoverStyle={{ backgroundColor: token(selected() ? "color.accent.surface" : "color.surface.raised"),
                    borderColor: selected() ? token("color.accent.borderSubtle") : "transparent" }}>
                  <View style={{ ...marketPanel(6), width: 32, height: 32, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                    <AppGlyph name={item().icon} size={17} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <TextLabel size={12} weight="600" style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>{item().name}</TextLabel>
                    <TextLabel tone="muted" size={10}>{item().slug} / v{item().releaseNumber}</TextLabel>
                    <TextLabel tone="secondary" size={10}>{submitterLabel(item().submitter)}</TextLabel>
                    <TextLabel tone="secondary" size={10}>{date(item().submittedAt)}</TextLabel>
                  </View>
                  <SubmissionBadge status={item().status} t={t} />
                </Button>;
              }}
            </Each>
            <If when={!queue().length}><TextLabel tone="muted" size={13}>{t("queueClear")}</TextLabel></If>
          </View>
          <View style={{ flex: 1, minWidth: 0, padding: narrowMarket() ? 14 : 20, gap: 14 }}>
            <If when={evidence()} else={
              <View style={{ ...marketRow, minHeight: 200, justifyContent: "center" }}>
                <Icon name="file-code" size={18} tone="muted" />
                <TextLabel tone="muted" size={13}>{t("reviewPlaceholder")}</TextLabel>
              </View>
            }>
              {detail => {
                const current = () => detail().submission;
                const facts = () => [
                  [t("submitterLabel"), submitterLabel(detail().submitter)],
                  [t("submittedAtLabel"), date(detail().submittedAt)],
                  [t("releaseLabel"), `v${current().releaseNumber}`],
                  [t("minimumOpenBitFunLabel"), current().minOpenBitFunVersion],
                  [t("licenseLabel"), current().license.spdxExpression || current().license.customUrl || t("notDeclared")],
                  [t("changelog"), current().changelog],
                ];
                const source = () => mode() === "diff" ? detail().sourceDiffs[file()] || t("noSourceChanges") : detail().sourceFiles[file()] || "";
                return <>
                  <View style={{ ...marketRow, gap: 10 }}>
                    <View style={{ ...marketPanel(), width: 50, height: 50, alignItems: "center", justifyContent: "center",
                      backgroundColor: token("color.accent.surfaceSubtle"), borderColor: token("color.accent.borderSubtle") }}>
                      <AppGlyph name={current().icon} size={23} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <TextLabel heading={2} size={18} weight="700">{current().name}</TextLabel>
                      <TextLabel tone="secondary" size={13}>{current().description}</TextLabel>
                    </View>
                  </View>
                  <PermissionCards permissions={current().permissions} t={t} />
                  <View style={{ display: "grid", gridTemplateColumns: narrowMarket() ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 9, marginTop: 4 }}>
                    <Each of={facts()} key={row => row[0]}>
                      {row => <View style={{ ...marketPanel(6), padding: 11, minWidth: 0, gap: 4 }}>
                        <TextLabel tone="muted" size={10}>{row()[0]}</TextLabel>
                        <TextLabel size={11.5} weight="600">{row()[1]}</TextLabel>
                      </View>}
                    </Each>
                  </View>
                  <If when={/^https?:\/\//iu.test(current().repositoryUrl ?? "") ? current().repositoryUrl : undefined}>
                    {link => <Link href={link()} style={marketRow}>
                      <TextLabel tone="accent" size={11.5}>{t("publicRepository")}</TextLabel>
                      <Icon name="external-link" tone="accent" size={13} />
                    </Link>}
                  </If>
                  <View style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 10 }}>
                    <Each of={current().screenshotUrls}>
                      {(url, index) => <View style={{ ...marketPanel(8), overflow: "hidden" }}>
                        <View style={{ aspectRatio: 16 / 9, overflow: "hidden", backgroundColor: token("color.surface.canvas") }}>
                          <MarketImage src={marketImageUrl(url(), "large-v1")} original={url()} fit="contain"
                            label={`${t("submissionScreenshot")} ${index() + 1}`} />
                        </View>
                        <TextLabel mono tone="muted" size={10} style={{ padding: 8 }}>
                          #{index() + 1} {detail().screenshotHashes[index()]}
                        </TextLabel>
                      </View>}
                    </Each>
                  </View>
                  <View style={{ ...marketPanel(6), padding: 9 }}>
                    <TextLabel size={11} tone="muted">{t("packageSha256")}</TextLabel>
                    <TextLabel mono size={11}>{current().packageSha256}</TextLabel>
                  </View>
                  <View style={{ ...marketPanel(8), padding: 10, gap: 8 }}>
                    <TabGroup<"current" | "diff"> label={t("currentSource")} value={mode()} onChange={mode.set}
                      items={[{ value: "current", label: t("currentSource") }, { value: "diff", label: t("sourceDiff") }]} />
                    <View style={{ ...marketRow, flexWrap: "wrap", gap: 4 }}>
                      <Each of={Object.keys(detail().sourceDiffs)}>{name =>
                        <Button label={name()} selected={file() === name()} size="sm" onPress={() => file.set(name())} />}</Each>
                    </View>
                    <ScrollArea style={{ minHeight: 140, maxHeight: 420, backgroundColor: token("color.surface.canvas") }}
                      contentStyle={{ padding: 12 }}>
                      <TextLabel mono tone="secondary" size={11.5} lineHeight={18}>{source()}</TextLabel>
                    </ScrollArea>
                  </View>
                  <View style={{ flexDirection: narrowMarket() ? "column" : "row", gap: 8 }}>
                    <MarketActionButton label={t("approve")} primary disabled={busy()} onPress={() => void review("approve")} />
                    <Field value={reason()} onChange={reason.set} label={t("rejectionReason")} placeholder={t("rejectionReason")}
                      style={{ flex: narrowMarket() ? undefined : 1 }} disabled={busy()} />
                    <MarketActionButton label={t("reject")} danger disabled={!reason().trim() || busy()} onPress={() => void review("reject")} />
                  </View>
                </>;
              }}
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

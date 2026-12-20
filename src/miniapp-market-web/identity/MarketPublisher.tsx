import { cleanup, effect, signal, View, windowSize, type JSX } from "nsh";
import { Field, Icon, Select, StatusPill, TextLabel, token } from "@openbitfun/nsh-ui";
import type { MessageKey } from "../src/i18n";
import { categoryLabel, marketCategories } from "../src/marketPresentation";
import type { CursorPage, MarketSubmission, Me, SubmissionStatus } from "../src/types";
import type { MarketFailure, MarketFileKind, MarketPage } from "./marketContracts";
import {
  AppGlyph, compactMarket, errorText, MarketActionButton, MarketNotice, marketPanel, marketRow, marketWidth,
  narrowMarket, navigateMarket, requestMarket, toMarketFailure, type Translate,
} from "./marketUi";

export const publisher = (maxWidth = 840) => ({
  width: Math.min(maxWidth, marketWidth()), alignSelf: "center" as const,
  paddingTop: compactMarket() ? 28 : 36, paddingBottom: 84, minWidth: 0,
});

export function PublisherTitle(props: { eyebrow: string; title: string; description?: string }) {
  const size = () => Math.max(22, Math.min(30, windowSize().width * 0.026));
  return (
    <View style={{ marginBottom: 24, maxWidth: 640 }}>
      <View style={{ ...marketRow, gap: 6, minHeight: 14 * 1.55 }}>
        <Icon name="shield-check" tone="accent" size={15} />
        <TextLabel tone="accent" size={11.5} lineHeight={17.825} weight="600"
          style={{ letterSpacing: 11.5 * 0.006 }}>{props.eyebrow}</TextLabel>
      </View>
      <TextLabel heading={1} weight={660} size={size()} lineHeight={size() * 1.16}
        style={{ marginTop: 10, marginBottom: props.description ? 13.5 : 8, letterSpacing: size() * -0.025 }}>{props.title}</TextLabel>
      <If when={props.description}>{text => <TextLabel tone="secondary" size={13.5} lineHeight={13.5 * 1.62}>{text()}</TextLabel>}</If>
    </View>
  );
}

export function PublisherLoading(props: { t: Translate }) {
  return <View accessibilityLiveRegion="polite" style={{ ...publisher(), alignItems: "center", padding: 64 }}>
    <TextLabel tone="muted">{props.t("loading")}</TextLabel>
  </View>;
}

export function PublisherAuthGate(props: { t: Translate; login: string }) {
  return (
    <View style={{ ...publisher(), minHeight: 420, justifyContent: "center", alignItems: "center", gap: 10 }}>
      <View style={{ ...marketPanel(), width: 52, height: 52, alignItems: "center", justifyContent: "center" }}>
        <Icon name="lock" size={24} />
      </View>
      <TextLabel heading={1} size={narrowMarket() ? 22 : 30} weight={660}>{props.t("signInRequired")}</TextLabel>
      <MarketActionButton label={props.t("signIn")} primary disabled={!props.login} onPress={() => navigateMarket(props.login)} />
    </View>
  );
}

function DesktopNotice(props: { t: Translate }) {
  return (
    <View style={{ ...marketRow, ...marketPanel(), backgroundColor: token("color.accent.surfaceSubtle"),
      borderColor: token("color.accent.borderSubtle"), padding: 12, alignItems: "flex-start" }}>
      <Icon name="package" size={18} tone="accent" />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <TextLabel size={13} weight="600">{props.t("submitWithDesktop")}</TextLabel>
        <TextLabel tone="secondary" size={12}>{props.t("desktopSubmissionHint")}</TextLabel>
      </View>
    </View>
  );
}

const statusLabels: Record<SubmissionStatus, MessageKey> = {
  draft: "statusDraft", submitted: "statusSubmitted", approved: "statusApproved", rejected: "statusRejected", withdrawn: "statusWithdrawn",
};
const statusTone = { draft: "accent", submitted: "accent", approved: "success", rejected: "danger", withdrawn: "danger" } as const;

export function SubmissionBadge(props: { status: SubmissionStatus; t: Translate }) {
  return <StatusPill label={props.t(statusLabels[props.status])} tone={statusTone[props.status]}
    style={{ minHeight: 19, alignSelf: "center", paddingVertical: 2, paddingHorizontal: 7 }} />;
}

export function MarketSubmissions(props: { t: Translate; enabled: boolean; me: Me }) {
  const items = signal<MarketSubmission[]>([]);
  const failure = signal<MarketFailure | null>(null);
  const busy = signal<string | null>(null);
  let active = true;
  cleanup(() => { active = false; });
  effect(() => {
    void props.me;
    let current = true;
    cleanup(() => { current = false; });
    void requestMarket<CursorPage<MarketSubmission>>({ name: "submissions" }).then(result => {
      if (!current) return;
      if (result.error) failure.set(result.error);
      else items.set(result.data.items);
    }, error => { if (current) failure.set(toMarketFailure(error)); });
  });
  async function withdraw(id: string) {
    if (busy()) return;
    busy.set(id);
    failure.set(null);
    try {
      const result = await requestMarket<null>({ name: "withdraw", id });
      if (!active) return;
      if (result.error) failure.set(result.error);
      else items.update(previous => previous.map(row => row.submissionId === id ? { ...row, status: "withdrawn" } : row));
    } catch (error) {
      if (active) failure.set(toMarketFailure(error));
    } finally {
      if (active) busy.set(null);
    }
  }
  return (
    <View style={publisher(1160)}>
      <PublisherTitle eyebrow={props.t("publisherHistory")} title={props.t("mySubmissions")} />
      <View style={{ gap: 8 }}>
        <If when={!props.enabled}><DesktopNotice t={props.t} /></If>
        <If when={failure()}>{error => <MarketNotice message={errorText(error(), props.t)} />}</If>
        <Each of={items()} key={item => item.submissionId}>
          {item => (
            <View style={{ ...marketPanel(), ...marketRow, padding: 12, gap: 11, flexWrap: "wrap" }}>
              <AppGlyph name={item().icon} size={23} />
              <View style={{ flex: 1, minWidth: 100, gap: 2 }}>
                <TextLabel heading={2} size={14} weight={640}>{item().name}</TextLabel>
                <TextLabel tone="muted" size={11}>{item().slug} / {props.t("releaseLabel")} {item().releaseNumber}</TextLabel>
                <If when={item().rejectionReason}>{reason => <TextLabel tone="danger" size={12}>{reason()}</TextLabel>}</If>
              </View>
              <SubmissionBadge status={item().status} t={props.t} />
              <TextLabel tone="muted" mono size={11}>{item().packageSha256?.slice(0, 12) || props.t("packagePending")}</TextLabel>
              <If when={props.enabled && (item().status === "draft" || item().status === "submitted")}>
                <MarketActionButton label={props.t("withdraw")} danger disabled={busy() !== null}
                  onPress={() => void withdraw(item().submissionId)} />
              </If>
            </View>
          )}
        </Each>
        <If when={!items().length && !failure()}>
          <View style={{ ...marketPanel(12), padding: 30, alignItems: "center", gap: 10 }}>
            <Icon name="package" size={24} tone="muted" />
            <TextLabel size={13}>{props.t("noSubmissions")}</TextLabel>
            <If when={props.enabled}>
              <MarketActionButton label={props.t("submit")} onPress={() => navigateMarket("/miniapp/submit")} />
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}

function Section(props: { legend: string; children: JSX.Element }) {
  return (
    <View role="group" accessibilityLabel={props.legend} style={{ ...marketPanel(), padding: 17, gap: 12 }}>
      <TextLabel weight="600" size={13} tone="accent">{props.legend}</TextLabel>
      {props.children}
    </View>
  );
}

function FieldGroup(props: { children: JSX.Element }) {
  return <View style={{ display: "grid", gridTemplateColumns: narrowMarket() ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10 }}>
    {props.children}
  </View>;
}

function Caption(props: { label: string; children: JSX.Element }) {
  return <View style={{ minWidth: 0, gap: 5 }}><TextLabel size={12} weight="600">{props.label}</TextLabel>{props.children}</View>;
}

export function MarketSubmit(props: {
  page: Extract<MarketPage, { kind: "submit" }>;
  t: Translate; enabled: boolean; configResolved: boolean; authResolved: boolean; me: Me | null; login: string;
}) {
  const t = props.t;
  return (
    <If when={props.configResolved} else={<PublisherLoading t={t} />}>
      <If when={props.enabled} else={
        <View style={publisher()}>
          <PublisherTitle eyebrow={t("publisherWorkspace")} title={t("webSubmissionDisabledTitle")} description={t("webSubmissionDisabledBody")} />
          <DesktopNotice t={t} />
        </View>
      }>
        <If when={props.authResolved} else={<PublisherLoading t={t} />}>
          <If when={props.me} else={<PublisherAuthGate t={t} login={props.login} />}>
            <SubmissionForm page={props.page} t={t} />
          </If>
        </If>
      </If>
    </If>
  );
}

function SubmissionForm(props: { page: Extract<MarketPage, { kind: "submit" }>; t: Translate }) {
  const t = props.t;
  const form = signal({
    slug: props.page.slug, releaseNumber: props.page.release, name: "", icon: "✦", category: "utilities", tags: "",
    description: "", minOpenBitFunVersion: "1.0.0", repositoryUrl: "", licenseKind: "spdx", licenseValue: "MIT", changelog: "",
  });
  const set = (name: keyof ReturnType<typeof form>, value: string) => form.update(current => ({ ...current, [name]: value }));
  const attachments = signal<Record<MarketFileKind, string[]>>({ package: [], screenshots: [] });
  const picking = signal(false);
  const busy = signal(false);
  const done = signal(false);
  const failure = signal<MarketFailure | null>(null);
  const valid = () => /^[a-z0-9][a-z0-9-]{2,62}$/u.test(form().slug) && Number.isSafeInteger(Number(form().releaseNumber)) &&
    Number(form().releaseNumber) >= 1 && [form().name, form().description, form().minOpenBitFunVersion, form().licenseValue, form().changelog]
      .every(value => !!value.trim());
  let alive = true;
  let redirect: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { alive = false; clearTimeout(redirect); });

  async function pick(kind: MarketFileKind) {
    if (picking() || busy() || done()) return;
    picking.set(true);
    try {
      const result = await requestMarket<string[]>({ name: "selection", kind });
      if (!alive) return;
      if (result.error) failure.set(result.error);
      else attachments.update(current => ({ ...current, [kind]: result.data }));
    } catch (error) {
      if (alive) failure.set(toMarketFailure(error));
    } finally {
      if (alive) picking.set(false);
    }
  }

  async function send() {
    if (!valid() || busy() || picking() || done()) return;
    if (!attachments().package.length || !attachments().screenshots.length) {
      failure.set({ code: "missing_review_bundle", message: "" });
      return;
    }
    const { licenseKind, licenseValue, releaseNumber, tags, icon, repositoryUrl, ...metadata } = form();
    const draft = {
      ...metadata, listingId: props.page.listingId, releaseNumber: Number(releaseNumber), icon: icon || "✦",
      tags: tags.split(",").map(tag => tag.trim()).filter(Boolean),
      license: licenseKind === "spdx" ? { spdxExpression: licenseValue } : { customUrl: licenseValue },
      repositoryUrl: repositoryUrl || undefined,
    };
    busy.set(true);
    failure.set(null);
    try {
      const saved = await requestMarket<MarketSubmission>({ name: "submit", draft });
      if (!alive) return;
      if (saved.error) failure.set(saved.error);
      else {
        done.set(true);
        redirect = setTimeout(() => navigateMarket("/miniapp/submissions"), 900);
      }
    } catch (error) {
      if (alive) failure.set(toMarketFailure(error));
    } finally {
      if (alive) busy.set(false);
    }
  }

  function Entry(props: { name: keyof ReturnType<typeof form>; label: MessageKey; placeholder?: string; readonly?: boolean;
    maxLength?: number; rows?: number; keyboardType?: "number-pad" | "url" }) {
    return (
      <Caption label={t(props.label)}>
        <Field label={t(props.label)} value={form()[props.name]} onChange={value => set(props.name, value)} onSubmit={() => void send()}
          disabled={busy() || done()} readonly={props.readonly} placeholder={props.placeholder}
          multiline={!!props.rows} maxLength={props.maxLength} keyboardType={props.keyboardType}
          style={{ ...marketPanel(6), minHeight: 36 }}
          inputStyle={props.rows ? { minHeight: props.rows * 20 + 10, paddingVertical: 6 } : { fontSize: 13 }} />
      </Caption>
    );
  }
  return (
    <View style={publisher()}>
      <PublisherTitle eyebrow={t("publisherWorkspace")} title={t("submitTitle")} description={t("submitIntro")} />
      <View style={{ gap: 13 }}>
        <If when={failure()}>{error => <MarketNotice message={errorText(error(), t)} />}</If>
        <If when={done()}><MarketNotice tone="success" message={t("submitted")} /></If>
        <Section legend={t("listingSection")}>
          <FieldGroup>
            <Entry name="slug" label="slugLabel" readonly={!!props.page.listingId} maxLength={63} />
            <Entry name="releaseNumber" label="releaseNumberLabel" readonly={!!props.page.listingId} keyboardType="number-pad" />
            <Entry name="name" label="nameLabel" maxLength={80} /><Entry name="icon" label="iconLabel" maxLength={8} />
            <Caption label={t("categoryLabel")}>
              <Select label={t("categoryLabel")} compact value={form().category} onChange={value => set("category", value)}
                items={marketCategories.map(value => ({ value, title: categoryLabel(value, t) }))}
                style={{ ...marketPanel(6), minHeight: 36, paddingHorizontal: 10 }} />
            </Caption>
            <Entry name="tags" label="tagsLabel" placeholder={t("tagsPlaceholder")} />
          </FieldGroup>
          <Entry name="description" label="descriptionLabel" rows={3} maxLength={500} />
        </Section>
        <Section legend={t("releaseSection")}>
          <FieldGroup>
            <Entry name="minOpenBitFunVersion" label="minOpenBitFunVersionLabel" />
            <Entry name="repositoryUrl" label="publicRepositoryOptional" keyboardType="url" placeholder="https://github.com/…" />
            <Caption label={t("licenseTypeLabel")}>
              <Select label={t("licenseTypeLabel")} compact value={form().licenseKind} onChange={value => set("licenseKind", value)}
                items={[{ value: "spdx", title: t("spdxExpression") }, { value: "custom", title: t("customLicenseUrl") }]}
                style={{ ...marketPanel(6), minHeight: 36, paddingHorizontal: 10 }} />
            </Caption>
            <Entry name="licenseValue" label="licenseLabel" />
          </FieldGroup>
          <Entry name="changelog" label="changelog" rows={4} />
        </Section>
        <Section legend={t("reviewBundle")}>
          <FieldGroup>
            <Each of={["package", "screenshots"] as const}>
              {kind => (
                <Caption label={kind() === "package" ? t("package") : `${t("screenshots")} (1–5)`}>
                  <MarketActionButton label={kind() === "package" ? t("package") : t("screenshots")} icon="file-code"
                    disabled={busy() || picking() || done()} onPress={() => void pick(kind())} />
                  <If when={attachments()[kind()].length}>
                    <TextLabel size={12} tone="muted">{attachments()[kind()].join(", ")}</TextLabel>
                  </If>
                  <If when={kind() === "screenshots"}><TextLabel size={11} tone="muted">{t("listingImageHint")}</TextLabel></If>
                </Caption>
              )}
            </Each>
          </FieldGroup>
          <View style={{ ...marketRow, ...marketPanel(), padding: 11, alignItems: "flex-start" }}>
            <Icon name="shield" size={18} tone="accent" />
            <View style={{ minWidth: 0, flex: 1, gap: 3 }}>
              <TextLabel size={12} weight="600">{t("beforeUpload")}</TextLabel>
              <TextLabel size={12} tone="secondary">{t("packageSafety")}</TextLabel>
            </View>
          </View>
        </Section>
        <MarketActionButton label={t(busy() ? "uploading" : "publishForReview")} icon="package"
          primary disabled={!valid() || busy() || picking() || done()} onPress={() => void send()} />
      </View>
    </View>
  );
}

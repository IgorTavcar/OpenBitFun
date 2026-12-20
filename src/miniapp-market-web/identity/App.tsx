import { cleanup, colorScheme, host, Image, mount, signal, View, windowSize, type ViewStyle } from "nsh";
import { Head } from "nsh/web";
import { Button, Field, Icon, Link, ScrollArea, Select, TextLabel, UiTheme, token } from "@openbitfun/nsh-ui";
import systemTokens from "@openbitfun/design-tokens/tokens.json";
import themeData from "@openbitfun/theme-openbitfun/theme-data.json";
import logo from "./.nsh/logo.png";
import { marketText, type Locale, type MessageKey } from "../src/i18n";
import type { Theme } from "../src/theme";
import type { EmailChallenge, IdentityFlow, IdentityPage, IdentityResult } from "./contracts";
import { Market } from "./Market";
import { requestMarket } from "./marketUi";

const fontFamily = "'PingFang SC', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Hiragino Sans GB', 'Microsoft YaHei UI', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif";
const monospace = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
function marketAppearance(theme: Theme) {
  const paint = themeData[theme];
  return { tokens: { ...systemTokens, ...paint,
    "component.button.primaryBackground": paint["color.action.primary.background"],
    "component.button.primaryBackgroundHover": paint["color.action.primary.hover"],
    "component.button.primaryBackgroundPressed": paint["color.action.primary.pressed"],
  }, fontFamily, monospace };
}
const themes = { light: marketAppearance("light"), dark: marketAppearance("dark") };
const locales = [
  { value: "en-US", title: "English" }, { value: "zh-CN", title: "简体中文" }, { value: "zh-TW", title: "繁體中文" },
] as const;

type Translate = (key: MessageKey) => string;
const narrow = () => windowSize().width <= 380;
const row = { flexDirection: "row", alignItems: "center", gap: 10 } satisfies ViewStyle;
const border = () => ({ borderWidth: 1, borderColor: token("color.border.subtle") });
const formField = () => ({
  minHeight: 50, paddingHorizontal: 14, gap: 10, borderRadius: 9, borderColor: token("color.border.strong"),
  backgroundColor: token("color.surface.canvas"),
});
const formButton = () => ({
  minHeight: 48, alignSelf: "stretch" as const, borderRadius: 9, gap: 10,
  backgroundColor: token("color.surface.tertiary"), borderColor: token("color.border.strong"),
});
const divider = () => ({ flex: 1, height: 1, backgroundColor: token("color.border.subtle") });

function Complete(props: { t: Translate; returnTo: string | null }) {
  const size = () => Math.max(22, Math.min(30, windowSize().width * 0.026));
  const resume = () => host.call("identity.return", { target: props.returnTo }).catch(() => undefined);
  if (props.returnTo) {
    const timer = setTimeout(resume, 120);
    cleanup(() => clearTimeout(timer));
  }
  return (
    <View style={{ minHeight: 420, width: "100%", maxWidth: 840, paddingHorizontal: 14,
      marginTop: windowSize().width <= 640 ? 28 : 36,
      alignItems: "center", alignSelf: "center", justifyContent: "center", gap: 4 }}>
      <View style={{ width: 52, height: 52, borderWidth: 1, borderRadius: 9, alignItems: "center", justifyContent: "center",
        marginBottom: 4, borderColor: token("color.status.success.border"), backgroundColor: token("color.status.success.surface") }}>
        <Icon name="check-circle" size={25} tone="success" />
      </View>
      <TextLabel size={size()} weight={660} lineHeight={size() * 1.16} heading={1}
        style={{ textAlign: "center", marginTop: 10, marginBottom: 8, letterSpacing: size() * -0.025 }}>
        {props.t("authComplete")}
      </TextLabel>
      <TextLabel tone="secondary" size={13.5} lineHeight={22} style={{ textAlign: "center", marginVertical: 13.5 }}>
        {props.t("authCompleteBody")}
      </TextLabel>
      <If when={props.returnTo}>
        {target => (
          <Link href={target()} onOpen={() => void resume()} style={{
            ...border(), minHeight: 36, borderRadius: 9, justifyContent: "center", paddingHorizontal: 12,
            backgroundColor: token("color.surface.tertiary"),
          }}>
            <TextLabel size={13} weight="600">{props.t("authReturnToApp")}</TextLabel>
          </Link>
        )}
      </If>
    </View>
  );
}

function SignIn(props: { locale: Locale; setLocale: (locale: Locale) => void; t: Translate }) {
  const t = props.t;
  const flow = signal<IdentityFlow | null>(null);
  const challenge = signal("");
  const email = signal("");
  const code = signal("");
  const error = signal<MessageKey | null>(null);
  const busy = signal(false);
  const retryAllowed = signal(false);
  const expired = () => error() === "emailFlowExpired";
  let retry: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  cleanup(() => { alive = false; clearTimeout(retry); });

  void host.call<IdentityResult<IdentityFlow>>("identity.begin")
    .then(response => {
      if (!alive) return;
      if (response.error) error.set(response.error);
      else flow.set(response.data);
    }, () => { if (alive) error.set("emailStartFailed"); });

  async function perform<T>(name: string, fields: object, complete?: (data: T) => void) {
    const active = flow();
    if (!active?.ticket || busy() || expired()) return;
    busy.set(true);
    error.set(null);
    try {
      const response = await host.call<IdentityResult<T>>(name, { ticket: active.ticket, locale: props.locale, ...fields });
      if (!alive) return;
      if (response.error) error.set(response.error);
      else complete?.(response.data);
    } catch {
      if (alive) error.set("emailStartFailed");
    } finally {
      if (alive) busy.set(false);
    }
  }
  function send() {
    void perform<EmailChallenge>("identity.send", { email: email() }, response => {
      challenge.set(response.challengeId);
      code.set("");
      clearTimeout(retry);
      retryAllowed.set(response.retryAfterSeconds <= 0);
      if (!retryAllowed()) retry = setTimeout(() => retryAllowed.set(true), response.retryAfterSeconds * 1000);
    });
  }
  function submit() {
    if (!challenge()) send();
    else if (/^\d{8}$/u.test(code())) void perform("identity.verify", { challenge: challenge(), code: code() });
    else error.set("emailCodeInvalid");
  }
  function changeEmail() {
    clearTimeout(retry);
    challenge.set("");
    code.set("");
    error.set(null);
  }
  const mainAction = () => t(busy() ? "authWorking" : challenge() ? "emailVerify" : "emailSendCode");

  return (
    <ScrollArea style={{ flex: 1 }} contentStyle={{
      minHeight: windowSize().height, alignItems: "center", justifyContent: "center",
      paddingVertical: narrow() ? 24 : 32, paddingHorizontal: narrow() ? 16 : 20,
    }}>
      <View style={{ width: "100%", maxWidth: 440, minWidth: 0 }}>
        <View style={{ ...row, justifyContent: "space-between", gap: 12, marginBottom: 24 }}>
          <View style={row}>
            <Image src={logo} testID="identity-brand-logo" fadeDuration={0}
              style={{ width: 36, height: 36, borderRadius: 9, flexShrink: 0 }} />
            <TextLabel size={narrow() ? 16 : 18} weight="600">OpenBitFun</TextLabel>
          </View>
          <Select items={locales} value={props.locale} onChange={props.setLocale} label={t("language")} compact
            prefix={<Icon name="globe" tone="secondary" size={16} />} />
        </View>
        <View role="region" accessibilityLabel={t("accountSignIn")} accessibilityState={{ busy: busy() }}
          style={{ ...border(), padding: narrow() ? 22 : 28, borderRadius: 16, backgroundColor: token("color.surface.panel") }}>
          <View style={{ ...border(), width: 48, height: 48, marginBottom: 20, alignItems: "center", justifyContent: "center",
            borderRadius: 12, backgroundColor: token("color.surface.tertiary") }}>
            <Icon name="key" tone="secondary" size={24} />
          </View>
          <TextLabel heading={1} size={narrow() ? 23 : 26} lineHeight={narrow() ? 30 : 34} weight="700"
            style={{ letterSpacing: narrow() ? -0.46 : -0.52 }}>{t("accountSignIn")}</TextLabel>
          <TextLabel tone="secondary" size={14} lineHeight={24} style={{ marginTop: 12, marginBottom: 28 }}>{t("emailLoginIntro")}</TextLabel>
          <If when={!flow() && !error()}><View accessibilityLiveRegion="polite"><TextLabel>{t("authWorking")}</TextLabel></View></If>
          <If when={flow()?.emailEnabled && !expired()}>
            <View style={{ gap: 10 }}>
              <TextLabel weight="500">{t("emailAddress")}</TextLabel>
              <Field testID="identity-email" label={t("emailAddress")} value={email()} onChange={email.set} onSubmit={submit}
                keyboardType="email-address" autoComplete="email" placeholder="you@example.com" maxLength={254}
                disabled={busy() || !!challenge()} prefix={<Icon name="mail" tone="muted" size={18} />}
                style={formField()} inputStyle={{ fontSize: 16, minHeight: 48 }} />
              <If when={!!challenge()}>
                <View accessibilityLiveRegion="polite" style={{ paddingVertical: 4 }}>
                  <TextLabel tone="secondary" size={13}>{t("emailCodeSent")}</TextLabel>
                </View>
                <TextLabel weight="500">{t("emailCode")}</TextLabel>
                <Field testID="identity-code" label={t("emailCode")} value={code()} onChange={text => code.set(text.replace(/\D/gu, ""))}
                  onSubmit={submit} keyboardType="number-pad" autoComplete="one-time-code" autoFocus disabled={busy()}
                  maxLength={8} prefix={<Icon name="key" tone="muted" size={18} />}
                  style={formField()} inputStyle={{ fontSize: 16, minHeight: 48, letterSpacing: 5.6, fontVariant: ["tabular-nums"] }} />
              </If>
              <Button label={mainAction()} testID="identity-submit" fullWidth disabled={busy() || !flow()?.ticket} onPress={submit}
                variant="primary" style={{ ...formButton(), marginTop: 8, backgroundColor: token("color.content.primary") }}>
                <TextLabel weight="600" style={{ color: token("color.surface.canvas") }}>{mainAction()}</TextLabel>
                <Icon name="arrow-right" size={18} tint={token("color.surface.canvas")} />
              </Button>
              <If when={!!challenge()}>
                <View style={{ ...row, justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <Button label={t(retryAllowed() ? "emailResend" : "emailResendWait")} variant="quiet" size="sm"
                    disabled={busy() || !retryAllowed()} onPress={send} style={{ minHeight: 44, paddingHorizontal: 0 }}>
                    <TextLabel size={13} tone={retryAllowed() ? "secondary" : "muted"}>{t(retryAllowed() ? "emailResend" : "emailResendWait")}</TextLabel>
                  </Button>
                  <Button label={t("emailChange")} variant="quiet" size="sm" disabled={busy()} onPress={changeEmail}
                    style={{ minHeight: 44, paddingHorizontal: 0 }}><TextLabel size={13} tone="secondary">{t("emailChange")}</TextLabel></Button>
                </View>
              </If>
            </View>
          </If>
          <If when={flow()?.emailEnabled && flow()?.githubEnabled && !expired()}>
            <View style={{ ...row, gap: 14, marginVertical: 22 }}>
              <View style={divider()} /><TextLabel size={12} tone="muted">{t("authOr")}</TextLabel><View style={divider()} />
            </View>
          </If>
          <If when={flow()?.githubEnabled && !expired()}>
            <Button label={t("githubSignIn")} fullWidth disabled={busy() || !flow()?.ticket}
              onPress={() => void perform("identity.github", {})} style={formButton()}>
              <Icon name="github" size={20} /><TextLabel weight="600">{t("githubSignIn")}</TextLabel>
            </Button>
          </If>
          <If when={flow() && !flow()?.emailEnabled && !flow()?.githubEnabled}><TextLabel>{t("emailUnavailable")}</TextLabel></If>
          <If when={error()}>{key => <View role="alert" style={{ marginTop: 16 }}><TextLabel tone="danger">{t(key())}</TextLabel></View>}</If>
        </View>
        <View style={{ ...row, justifyContent: "center", alignItems: "flex-start", gap: 7, marginTop: 20 }}>
          <Icon name="shield-check" size={16} tone="muted" />
          <TextLabel tone="muted" size={12} style={{ flexShrink: 1, textAlign: "center" }}>{t("authPrivate")}</TextLabel>
        </View>
      </View>
    </ScrollArea>
  );
}

function App() {
  const page = signal<IdentityPage | null>(null);
  const language = signal<Locale>("en-US");
  const theme = signal<Theme | null>(null);
  const failed = signal(false);
  const t: Translate = key => marketText(language(), key);
  function setLocale(locale: Locale) {
    language.set(locale);
    void host.call("identity.locale", { locale }).catch(() => undefined);
  }
  host.on<Theme>("identity.theme", theme.set);
  void host.call<IdentityPage>("identity.page").then(result => {
    language.set(result.locale);
    theme.set(result.theme);
    page.set(result);
  }, () => failed.set(true));
  return (
    <UiTheme.Provider value={themes[theme() ?? colorScheme()]}>
      <Head lang={language()} title={page()?.market ? "OpenBitFun MiniApp Market"
        : `OpenBitFun · ${t(page()?.complete ? "authComplete" : "signIn")}`} />
      <View style={{ flex: 1, backgroundColor: page()?.complete || page()?.market
        ? "transparent" : token("color.surface.canvas") }}>
        <If when={page()} else={
          <View accessibilityLiveRegion="polite" style={{ alignItems: "center", justifyContent: "center", flex: 1 }}>
            <TextLabel tone={failed() ? "danger" : "muted"}>{t(failed() ? "emailStartFailed" : "authWorking")}</TextLabel>
          </View>
        }>
          {ready => (
            <If when={ready().market} else={
              <If when={ready().complete} else={<SignIn locale={language()} setLocale={setLocale} t={t} />}>
                <Complete t={t} returnTo={ready().returnTo} />
              </If>
            }>
              {market => <Market page={market()} locale={language()} theme={theme() ?? colorScheme()} setLocale={setLocale} t={t}
                setTheme={next => { theme.set(next); void requestMarket({ name: "theme", theme: next }); }} />}
            </If>
          )}
        </If>
      </View>
    </UiTheme.Provider>
  );
}

export default App;
mount(App);

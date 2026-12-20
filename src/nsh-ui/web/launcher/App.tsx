import { cleanup, colorScheme, host, mount, safeAreaInsets, signal, View, windowSize, type JSX } from "nsh";
import { DesignSystemProvider, space, TextLabel, token } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { OpenBitFunAppIcon } from "../../../../design-system/packages/nsh-ui/src/brand";
import { ScrollArea } from "../../../../design-system/packages/nsh-ui/src/content";
import { Button, Field } from "../../../../design-system/packages/nsh-ui/src/controls";
import { Alert, Dialog, LoadingState } from "../../../../design-system/packages/nsh-ui/src/feedback";
import { Icon } from "../../../../design-system/packages/nsh-ui/src/icon";
import { ProgressBar } from "../../../../design-system/packages/nsh-ui/src/progress";
import { designTokens } from "../../src/generated/designTokens";
import browserSignIn from "../../../../design-system/packages/theme-openbitfun/src/browser-sign-in.json";

type LauncherView = {
  locale: string;
  phase: "starting" | "opening" | "email" | "github" | "code" | "devices";
  signedIn: boolean;
  busy: boolean;
  email: string;
  code: string;
  codeLength: number;
  githubAvailable: boolean;
  githubExpired: boolean;
  githubCopied?: boolean;
  connectingId: string | null;
  error: string;
  percent: number | null;
  progress: string;
  devices: readonly { id: string; name: string; connectable: boolean; status: string }[];
  disclaimerOpen: boolean;
  disclaimerDetails: boolean;
  keyRisks: readonly string[];
  details: readonly string[];
  resendSeconds: number;
  labels: Readonly<Record<string, string>>;
};

type ActionName = "email" | "requestCode" | "code" | "verifyCode" | "resend" | "github" | "openGithub" | "copyGithub" | "pollGithub"
  | "backToEmail" | "disclaimerDetails" | "declineDisclaimer" | "agreeDisclaimer" | "retry" | "connect" | "signOut";
type Action = (name: ActionName, value?: string) => void;

function SignInHeader(props: { title: string; description: string }) {
  return <View style={{ gap: space(2), minWidth: 0, marginBottom: 22 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) + space(1) / 2, marginBottom: space(2) + space(1) / 2 }}>
      <OpenBitFunAppIcon source="/favicon.svg" size={28} style={{ borderRadius: 7 }} />
      <TextLabel size={15} weight="600" style={{ letterSpacing: -0.15 }}>OpenBitFun</TextLabel>
    </View>
    <TextLabel heading={1} size={22} lineHeight={28} weight="600" style={{ letterSpacing: -0.44 }}>{props.title}</TextLabel>
    <TextLabel size={14} lineHeight={21} tone="secondary">{props.description}</TextLabel>
  </View>;
}

function AuthError(props: { message: string }) {
  return <If when={props.message}>
    {message => <Alert tone="danger" message={message()} testID="launcher-error" presentation="inline"
      style={{ marginBottom: 14 }} />}
  </If>;
}

const signInFieldStyle = { minHeight: 40, paddingHorizontal: 12 };
const scheme = () => colorScheme() === "dark" ? "dark" : "light";
const fieldFocusShadow = () => `0 0 0 3px ${browserSignIn[scheme()].focusRing}`;
const actionStyle = { height: 40, borderRadius: 8 };

function EmailStep(props: { view: LauncherView; send: Action }) {
  const email = signal(props.view.email);
  return <View accessibilityLabel="controller-email">
    <SignInHeader title={props.view.labels.signInTitle} description={props.view.labels.signInBody} />
    <View style={{ gap: 6, marginBottom: 10 }}>
      <TextLabel size={13} tone="secondary" weight="500">{props.view.labels.emailLabel}</TextLabel>
      <Field testID="controller-email-input" label={props.view.labels.emailLabel} keyboardType="email-address" autoComplete="email" maxLength={254}
        autoFocus={!props.view.disclaimerOpen} value={email()} placeholder={props.view.labels.emailPlaceholder}
        style={signInFieldStyle} focusShadow={fieldFocusShadow()} inputStyle={{ minHeight: 38, fontSize: 14 }}
        disabled={props.view.busy} onSubmit={() => props.send("requestCode", email())}
        onChange={value => { email.set(value); props.send("email", value); }} />
    </View>
    <TextLabel size={12} tone="muted" style={{ marginBottom: 14 }}>{props.view.labels.codeNote}</TextLabel>
    <AuthError message={props.view.error} />
    <Button label={props.view.labels.continue} testID="controller-continue" variant="primary"
      fullWidth pill={false} style={actionStyle} loading={props.view.busy} onPress={() => props.send("requestCode", email())} />
    <If when={props.view.githubAvailable}>
      <Button label={props.view.labels.gitHub} testID="controller-github" variant="secondary" fullWidth pill={false}
        style={{ ...actionStyle, marginTop: space(2) }} disabled={props.view.busy} onPress={() => props.send("github")} />
    </If>
  </View>;
}

function CodeStep(props: { view: LauncherView; send: Action }) {
  const code = signal(props.view.code);
  return <View accessibilityLabel="controller-code" style={{ gap: space(3) }}>
    <SignInHeader title={props.view.labels.codeTitle} description={props.view.labels.codeBody} />
    <Field testID="controller-code-input" label={props.view.labels.codeTitle} keyboardType="number-pad" autoComplete="one-time-code"
      autoFocus value={code()} placeholder={"0".repeat(props.view.codeLength)} disabled={props.view.busy}
      style={signInFieldStyle} focusShadow={fieldFocusShadow()}
      inputStyle={{ minHeight: 38, fontFamily: designTokens.fonts.mono, fontSize: 16, letterSpacing: 2.56, textAlign: "center" }}
      onSubmit={() => props.send("verifyCode", code())} onChange={value => { code.set(value); props.send("code", value); }} />
    <AuthError message={props.view.error} />
    <Button label={props.view.labels.signIn} testID="controller-sign-in" fullWidth pill={false} variant="primary"
      loading={props.view.busy} onPress={() => props.send("verifyCode", code())} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: space(2) }}>
      <Button label={props.view.labels.resend} testID="launcher-resend-btn" size="sm" variant="text"
        disabled={props.view.busy || props.view.resendSeconds > 0} onPress={() => { code.set(""); props.send("resend"); }} />
      <Button label={props.view.labels.otherEmail} size="sm" variant="text" disabled={props.view.busy}
        onPress={() => props.send("backToEmail")} />
    </View>
  </View>;
}

function GitHubStep(props: { view: LauncherView; send: Action }) {
  return <View style={{ gap: space(3) }}>
    <SignInHeader title={props.view.labels.browserTitle} description={props.view.labels.githubBody} />
    <AuthError message={props.view.error} />
    <Button label={props.view.githubExpired ? props.view.labels.startAgain : props.view.labels.openPage}
      variant="primary" fullWidth pill={false} disabled={props.view.busy} onPress={() => props.send(props.view.githubExpired ? "github" : "openGithub")} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: space(2) }}>
      <If when={!props.view.githubExpired}><Button label={props.view.labels.copyLink} size="sm" variant="text"
        disabled={props.view.busy} onPress={() => props.send("copyGithub")} /></If>
      <If when={!props.view.githubExpired}><Button label={props.view.labels.checkNow} size="sm" variant="text"
        disabled={props.view.busy} onPress={() => props.send("pollGithub")} /></If>
      <Button label={props.view.labels.cancel} size="sm" variant="text" disabled={props.view.busy}
        onPress={() => props.send("backToEmail")} />
    </View>
  </View>;
}

function DeviceStep(props: { view: LauncherView; send: Action }) {
  return <View accessibilityLabel="controller-devices" style={{ gap: space(3) }}>
    <SignInHeader title={props.view.labels.noneTitle} description={props.view.error || props.view.labels.noneBody} />
    <Button label={props.view.labels.tryAgain} variant="primary" fullWidth pill={false} disabled={!!props.view.connectingId}
      onPress={() => props.send("retry")} />
    <Each of={props.view.devices} key={device => device.id}>{device =>
      <Button label={device().name} testID={`controller-connect-${device().id}`} variant="outline" pill={false} fullWidth
        disabled={!device().connectable || !!props.view.connectingId} loading={props.view.connectingId === device().id}
        trailingIcon={device().connectable && !device().status ? "chevron-right" : undefined} onPress={() => props.send("connect", device().id)}>
        <View style={{ flexDirection: "row", width: "100%", minWidth: 0, alignItems: "center", justifyContent: "space-between", gap: space(2) }}>
          <TextLabel style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>{device().name}</TextLabel>
          <TextLabel tone="muted" size={11} style={{ flexShrink: 1 }}>{device().status}</TextLabel>
        </View>
      </Button>}
    </Each>
  </View>;
}

function Disclaimer(props: { view: LauncherView; send: Action }) {
  return <Dialog open={props.view.disclaimerOpen} title={props.view.labels.disclaimerTitle} size="lg" dismissible={false}
    testID="remote-disclaimer-modal" onOpenChange={() => {}} footer={<>
      <Button label={props.view.labels.decline} testID="remote-disclaimer-decline" variant="secondary"
        onPress={() => props.send("declineDisclaimer")} />
      <Button label={props.view.labels.agree} testID="remote-disclaimer-agree" variant="primary"
        onPress={() => props.send("agreeDisclaimer")} />
    </>}>
    <View style={{ gap: space(3), paddingBottom: space(3) }}>
      <TextLabel>{props.view.labels.disclaimerIntro}</TextLabel>
      <TextLabel weight="600">{props.view.labels.disclaimerKeyRisks}</TextLabel>
      <Each of={props.view.keyRisks} key="index">{(text, index) => <TextLabel>{`${index() + 1}. ${text()}`}</TextLabel>}</Each>
      <If when={props.view.details.length > 0}><Button label={props.view.labels.disclaimerFullDetails}
        variant="text" size="sm" expanded={props.view.disclaimerDetails} leadingIcon={props.view.disclaimerDetails ? "chevron-down" : "chevron-right"}
        onPress={() => props.send("disclaimerDetails")} /></If>
      <If when={props.view.disclaimerDetails}>
        <Each of={props.view.details} key="index">{(text, index) =>
          <TextLabel>{`${props.view.keyRisks.length + index() + 1}. ${text()}`}</TextLabel>}</Each>
      </If>
    </View>
  </Dialog>;
}

function Launcher() {
  const view = signal<LauncherView | null>(null);
  const transportError = signal(false);
  const insets = safeAreaInsets();
  const load = () => {
    transportError.set(false);
    void host.call<LauncherView>("launcher.load", {}).then(next => { if (!view()) view.set(next); }, () => transportError.set(true));
  };
  const send: Action = (name, value) => {
    void host.call("launcher.action", { name, value, id: name === "connect" ? value : undefined }, { timeout: 0 })
      .catch(() => transportError.set(true));
  };
  cleanup(host.on<LauncherView>("launcher.view", view.set));
  load();
  const appearance = () => {
    const paint = browserSignIn[scheme()];
    return { tokens: { ...designTokens.componentTokens, ...designTokens[scheme()].skinPaintDefaults,
      "color.surface.scene": paint.background, "color.surface.raised": paint.dialog,
      "color.content.primary": paint.text, "color.content.secondary": paint.secondary,
      "color.content.muted": paint.muted, "color.accent.default": paint.text,
      "color.field.background": paint.field, "color.field.backgroundHover": paint.field,
      "color.field.placeholder": paint.muted, "color.field.border": paint.borderStrong,
      "color.field.borderHover": paint.borderStrong, "color.field.borderActive": paint.text,
      "color.border.default": paint.borderStrong, "color.border.subtle": paint.border,
      "color.status.danger.content": paint.error, "color.action.primary.background": paint.button,
      "color.action.primary.hover": paint.buttonHover, "color.action.primary.pressed": paint.buttonHover,
      "color.action.primary.content": paint.buttonText, "component.button.primaryBackground": paint.button,
      "component.button.primaryBackgroundHover": paint.buttonHover, "component.button.primaryBackgroundPressed": paint.buttonHover,
      "component.button.fillBackground": paint.field,
      "component.button.fillBackgroundHover": paint.fieldHover,
    }, fontFamily: browserSignIn.fontFamily, monospace: designTokens.fonts.mono };
  };
  const opening = () => !view() || view()?.phase === "starting" || view()?.phase === "opening";
  return <DesignSystemProvider appearance={appearance()}>
    <ScrollArea style={{ flex: 1, backgroundColor: token("color.surface.scene") }} contentStyle={{ minHeight: windowSize().height,
      alignItems: "center", paddingHorizontal: space(6), paddingTop: insets().top, paddingBottom: insets().bottom }}>
      <View style={{ flexGrow: opening() ? 40 : 22, flexBasis: space(8), flexShrink: 1 }} />
      <View style={{ width: "100%", maxWidth: 360, minWidth: 0, gap: space(4) }}>
        <If when={transportError()} else={
          <If when={view()} else={<LoadingState label="OpenBitFun" />}>
            {current => <>
                <If when={current().phase === "starting" || current().phase === "opening"}>
                  <LoadingState label={current().labels.opening} />
                  <If when={current().percent != null}>
                    <ProgressBar value={current().percent ?? 0} accessibilityLabel={current().labels.opening} height={4} radius={2}
                      color={token("color.action.primary.background")} trackColor={token("color.border.subtle")} />
                    <TextLabel tone="muted" size={12} style={{ textAlign: "center" }}>{current().progress}</TextLabel>
                  </If>
                </If>
                <If when={current().phase === "email"}><EmailStep view={current()} send={send} /></If>
                <If when={current().phase === "code"}><CodeStep view={current()} send={send} /></If>
                <If when={current().phase === "github"}><GitHubStep view={current()} send={send} /></If>
                <If when={current().phase === "devices"}><DeviceStep view={current()} send={send} /></If>
              <Disclaimer view={current()} send={send} />
            </>}
          </If>
        }>
          <Alert tone="danger" title="OpenBitFun" message={view()?.labels.noneBody ?? "Could not open OpenBitFun."} />
          <Button label={view()?.labels.tryAgain ?? "Try again"} onPress={load} />
        </If>
      </View>
      <View style={{ flexGrow: opening() ? 60 : 78, flexBasis: space(8), flexShrink: 1 }} />
      <If when={view()}>{current => <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "center",
        gap: space(2), paddingTop: space(4), paddingBottom: space(6) + space(1) }}>
        <Icon name="lock" size={13} tone="muted" />
        <TextLabel tone="muted" size={12}>{current().labels.encrypted}</TextLabel>
        <If when={current().signedIn}>
          <Button label={current().labels.signOut} testID="controller-sign-out" size="xs" variant="text"
            disabled={current().busy} onPress={() => send("signOut")} />
        </If>
      </View>}</If>
    </ScrollArea>
  </DesignSystemProvider>;
}

mount(() => <Launcher />);

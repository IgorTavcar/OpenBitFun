import { signal, View } from "nsh";
import { Button, CardSurface, OpenBitFunAppIcon, OpenBitFunBrandMotion, OpenBitFunMark, OpenBitFunSolidMark,
  RollingText, ShimmerText, SubagentHatch, TabGroup, ThinkingIndicator, token, VoiceCallPanel, VoiceParticleLogo } from "@openbitfun/nsh-ui";
import type { LabTranslate } from "../src/nativeLabContract";
import appIcon from "./.nsh/lab-icon.png";
import appMark from "./.nsh/lab-mark.png";
import { LabText, size, space } from "./chrome";

const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, gap: space(2), minWidth: 0 });

export function BrandReferenceSample(props: { name: string; state: string }) {
  const active = props.state !== "paused";
  switch (props.name) {
    case "OpenBitFunSolidMark": return <OpenBitFunSolidMark source={appMark} size={160} />;
    case "OpenBitFunAppIcon": return <OpenBitFunAppIcon source={appIcon} size={128} />;
    case "OpenBitFunMark": return <OpenBitFunMark size={120} motion={props.state === "static" ? "none" : "breathe"} active={active} />;
    case "OpenBitFunBrandMotion": return <If when={props.state === "playing"} else={<View style={[row(), { gap: space(4), flexWrap: "wrap" }]}>
      <Each of={[10, 12, 14, 16, 24, 32]}>{extent => <OpenBitFunBrandMotion size={extent()} active={active}
        variant={props.state === "counter-rotate" ? "counter-rotate" : "construction"} />}</Each>
    </View>}><OpenBitFunBrandMotion size={160} active /></If>;
    case "SubagentHatch": return <SubagentHatch id="robot-01" size={96} active={active}
      phase={props.state === "ready" || props.state === "stopped" ? props.state : "incubating"} />;
    case "VoiceParticleLogo": return <View style={{ width: 300, maxWidth: "100%", height: 300, alignItems: "center", justifyContent: "center",
      borderRadius: size("radius.xl"), backgroundColor: token("color.content.onLight") }}>
      <VoiceParticleLogo size={268} ink={token("color.content.inverse")} active={active} />
    </View>;
  }
}

export function MotionSample(props: { t: LabTranslate; name: string; state: string }) {
  switch (props.name) {
    case "VoiceCallPanel": return <VoiceCallExample t={props.t} state={props.state} />;
    case "RollingText": return <RollingExample t={props.t} />;
    case "ShimmerText": return <ShimmerText text={props.t("components.preview.flowChat.running")} active={props.state !== "static"} />;
    case "ThinkingIndicator": return <ThinkingExample t={props.t} active={props.state !== "static"} />;
  }
}

function VoiceCallExample(props: { t: LabTranslate; state: string }) {
  const t = props.t;
  const muted = signal(props.state === "muted");
  const closed = signal(false);
  const settings = signal(false);
  const phase = () => props.state === "connecting" || props.state === "ending" || props.state === "error" ? props.state : "live";
  const close = () => closed.set(true);
  return <If when={!closed()} else={<Button label={t("voice.preview.reopen")} onPress={() => closed.set(false)} />}>
    <VoiceCallPanel title={t("voice.preview.title")} phase={phase()} muted={muted()} userTranscript={t("voice.preview.user")}
      assistantTranscript={t("voice.preview.assistant")} onBack={close} onClose={close} onEnd={close}
      onToggleMute={() => muted.set(!muted())} onOpenSettings={() => settings.set(!settings())}
      status={settings() ? t("voice.preview.settingsRequested") : phase() === "live" ? undefined :
        t(phase() === "connecting" ? "voice.preview.connecting" : phase() === "ending" ? "voice.preview.ending" : "voice.preview.error")}
      labels={{ back: t("voice.preview.back"), close: t("components.preview.close"), mute: t("voice.preview.mute"),
        unmute: t("voice.preview.unmute"), settings: t("voice.preview.settings"), end: t("voice.preview.end") }}
      style={{ width: "100%", maxWidth: 480, height: 620 }} />
  </If>;
}

function RollingExample(props: { t: LabTranslate }) {
  const index = signal(0);
  const t = props.t;
  const labels = () => [t("components.preview.welcome"), t("components.preview.rollingTextLong"), t("components.preview.session")];
  const text = () => labels()[index() % 3];
  return <View style={{ width: 240, maxWidth: "100%", minWidth: 0, gap: space(3) }}>
    <RollingText text={text()} transitionKey={index()} behavior="marquee" marqueeActive />
    <TabGroup label={t("components.preview.tabGroupLabel")} items={[{ value: "label", label: text() }]} value="label" onChange={() => {}} size="sm" />
    <Button label={t("components.preview.replaceText")} size="sm" onPress={() => index.update(value => value + 1)} />
  </View>;
}

function ThinkingExample(props: { t: LabTranslate; active: boolean }) {
  const active = signal(props.active);
  const t = props.t;
  return <View style={{ width: "100%", gap: space(4), minWidth: 0 }}>
    <LabText role="heading.card" heading={3}>{t("thinkingIndicator.title")}</LabText>
    <LabText role="body.sm" tone="secondary">{t("thinkingIndicator.route")}</LabText>
    <CardSurface appearance="subtle" style={{ ...row(), padding: space(4) }}>
      <ThinkingIndicator size={72} active={active()} /><View style={{ flex: 1, minWidth: 0 }}><LabText role="body.sm">{t("thinkingIndicator.detail")}</LabText></View>
    </CardSurface>
    <Button label={t(active() ? "thinkingIndicator.stop" : "thinkingIndicator.play")} size="sm" onPress={() => active.set(!active())} />
    <LabText role="heading.card" heading={3}>{t("thinkingIndicator.sizes")}</LabText>
    <View style={[row(), { flexWrap: "wrap", gap: space(4) }]}>
      <Each of={["2xs", "xs", "sm", "md", "lg"] as const}>{item => <View style={{ gap: space(2), alignItems: "center" }}>
        <ThinkingIndicator size={item()} active={active()} /><LabText role="code.sm" tone="muted">{item()}</LabText>
      </View>}</Each>
    </View>
    <LabText role="body.xs" tone="secondary">{t("thinkingIndicator.note")}</LabText>
  </View>;
}

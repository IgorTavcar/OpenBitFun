import { signal, View, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { sizeToken, space, TextLabel, token } from "./appearance";
import { VoiceParticleLogo, type VoiceParticleAudioReader } from "./brand";
import { IconButton } from "./controls";
import { ScrollArea } from "./content";
import type { LibraryIconName } from "./icon";

const alpha = (color: string, opacity: number) => /^#[\da-f]{6}$/iu.test(color)
  ? `${color}${Math.round(opacity * 255).toString(16).padStart(2, "0")}` : color;

export type VoiceCallPanelProps = { title: string; labels: { back: string; close: string; mute: string; unmute: string; settings: string; end: string };
  phase?: "connecting" | "live" | "ending" | "error"; muted?: boolean; userTranscript?: string; assistantTranscript?: string;
  status?: JSX.Element; readAudio?: VoiceParticleAudioReader; presentation?: "card" | "embedded";
  onBack: () => void; onClose: () => void; onToggleMute: () => void; onOpenSettings: () => void; onEnd: () => void;
  style?: StyleProp<ViewStyle> };

function callAction(compact: boolean, label: string, name: LibraryIconName, onPress: () => void, header = false, disabled = false, selected?: boolean) {
  const foreground = () => token("color.content.onDark");
  const foregroundTint = (opacity: number) => alpha(foreground(), opacity);
  return <IconButton label={label} tooltip={label} shape="circle" selected={selected} disabled={disabled} onPress={onPress}
      name={name} iconSize={header ? 20 : 28} iconColor={foreground()}
      size={header ? 40 : compact ? 56 : 74} style={{ backgroundColor: name === "xmark" ? "transparent" : foregroundTint(header ? 0.1 : 0.2),
        opacity: name === "xmark" ? 0.5 : 1 }} hoverStyle={{ backgroundColor: foregroundTint(0.3), opacity: 1 }}
      activeStyle={{ backgroundColor: foregroundTint(0.4), opacity: 1 }} />;
}

export function VoiceCallHeader(props: Pick<VoiceCallPanelProps, "title" | "onBack" | "onClose"> & { backLabel: string; closeLabel: string }) {
  const foreground = () => token("color.content.onDark");
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space(3), paddingHorizontal: space(6), paddingTop: space(5) }}>
      {callAction(false, props.backLabel, "arrow-left", props.onBack, true)}
      <TextLabel heading={2} size={sizeToken("type.heading.panel.fontSize")} weight="600"
        style={{ flex: 1, minWidth: 0, color: foreground() }}>{props.title}</TextLabel>
      {callAction(false, props.closeLabel, "xmark", props.onClose, true)}
    </View>;
}

export function VoiceCallIdentity(props: Pick<VoiceCallPanelProps, "readAudio"> & { height?: number; active?: boolean }) {
  const height = () => props.height ?? 0;
  return <View style={{ alignItems: "center", justifyContent: "center", minHeight: 120, pointerEvents: "none" }}>
      <VoiceParticleLogo size={height() > 0 ? Math.max(120, Math.min(268, height() * 0.44)) : 160} ink={token("color.content.onDark")}
        active={props.active} readAudio={props.readAudio} />
    </View>;
}

export function VoiceCallTranscript(props: Pick<VoiceCallPanelProps, "status" | "userTranscript" | "assistantTranscript">) {
  const foreground = () => token("color.content.onDark");
  return <ScrollArea style={{ flex: 1, minHeight: 0 }} contentStyle={{ paddingLeft: space(10), paddingRight: space(6), paddingVertical: space(2) }}>
      <View accessibilityLiveRegion="polite" style={{ gap: space(8) + space(1), minWidth: 0 }}>
        <If when={props.status != null}><TextLabel style={{ color: alpha(foreground(), 0.75) }}>{props.status}</TextLabel></If>
        <If when={props.userTranscript}>{text => <View style={{ alignSelf: "flex-end", padding: space(3), borderRadius: sizeToken("radius.lg"),
          backgroundColor: alpha(foreground(), 0.12) }}><TextLabel size={sizeToken("type.body.lg.fontSize")} style={{ color: foreground() }}>{text()}</TextLabel></View>}</If>
        <If when={props.assistantTranscript}>{text => <TextLabel size={sizeToken("type.body.lg.fontSize")} style={{ color: foreground() }}>{text()}</TextLabel>}</If>
      </View>
    </ScrollArea>;
}

export function VoiceCallControls(props: Pick<VoiceCallPanelProps, "labels" | "phase" | "muted" | "onToggleMute" | "onOpenSettings" | "onEnd"> & { height: number; compact?: boolean }) {
  const compact = () => props.compact ?? props.height < 520;
  return <View role="toolbar" style={{ flexDirection: "row", justifyContent: "center", alignItems: "center", gap: space(3),
      paddingTop: space(compact() ? 3 : 6), paddingBottom: compact() ? space(3) : Math.min(54, Math.max(space(5), props.height * 0.074)) }}>
      {callAction(compact(), props.muted ? props.labels.unmute : props.labels.mute, props.muted ? "mic-off" : "mic", props.onToggleMute, false,
        props.phase === "connecting" || props.phase === "ending", props.muted)}
      {callAction(compact(), props.labels.settings, "settings", props.onOpenSettings)}
      {callAction(compact(), props.labels.end, "phone", props.onEnd, false, props.phase === "ending")}
    </View>;
}

export function VoiceCallPanel(props: VoiceCallPanelProps) {
  const height = signal(0);
  const phase = () => props.phase ?? "live";
  const embedded = () => props.presentation === "embedded";
  return <View role="region" accessibilityLabel={props.title} onLayout={event => height.set(event.bounds.size.height)}
    style={[{ width: "100%", minWidth: 0, minHeight: 280, overflow: "hidden",
      borderRadius: embedded() ? 0 : space(8) + space(1),
      backdropFilter: embedded() ? undefined : token("overlay.dialog.footerBlur"),
      backgroundColor: embedded() ? "transparent" : alpha(token("color.content.onLight"), 0.8) }, props.style]}>
    <VoiceCallHeader title={props.title} backLabel={props.labels.back} closeLabel={props.labels.close} onBack={props.onBack} onClose={props.onClose} />
    <VoiceCallIdentity height={height()} active={phase() === "live" || phase() === "connecting"} readAudio={props.readAudio} />
    <VoiceCallTranscript status={props.status} userTranscript={props.userTranscript} assistantTranscript={props.assistantTranscript} />
    <VoiceCallControls labels={props.labels} height={height()} phase={phase()} muted={props.muted}
      onToggleMute={props.onToggleMute} onOpenSettings={props.onOpenSettings} onEnd={props.onEnd} />
  </View>;
}

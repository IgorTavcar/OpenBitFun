import { Image, View, type ImageProps } from "nsh";
import type { VoiceParticleAudioReader } from "../../ui/src/brand/VoiceParticleLogo/voiceParticleDynamics";
import { sizeToken, token, useAppearance } from "./appearance";
import { OutlineMark } from "./brandArtwork";
import { FlowMark, VoiceParticleMark } from "./brandMotion";

export { CharacterArt, characterIds, createCharacterPlayer, SubagentHatch, OutlineMark,
  type CharacterId, type HatchPhase } from "./brandArtwork";
export { FlowMark, VoiceParticleMark } from "./brandMotion";
export type { VoiceParticleAudioReader } from "../../ui/src/brand/VoiceParticleLogo/voiceParticleDynamics";

interface ArtworkProps { label?: string; size?: number; style?: ImageProps["style"] }
type ImageArtworkProps = ArtworkProps & { source?: ImageProps["src"] };

export function OpenBitFunSolidMark(props: ImageArtworkProps) {
  const source = () => props.source ?? useAppearance().artwork?.solidMark;
  return <If when={source()} else={<OpenBitFunMark {...props} />}>
    {image => <Image src={image()} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}
      style={[{ width: props.size ?? 64, height: props.size ?? 64, flexShrink: 0, objectFit: "contain" }, props.style]} />}
  </If>;
}

export function OpenBitFunAppIcon(props: ImageArtworkProps) {
  const source = () => props.source ?? useAppearance().artwork?.appIcon;
  return <If when={source()} else={<View style={{ alignSelf: "flex-start", borderRadius: sizeToken("radius.lg"),
    backgroundColor: token("color.action.primary.background") }}><OpenBitFunMark {...props} ink={token("color.action.primary.content")} /></View>}>
    {image => <Image src={image()} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}
      style={[{ width: props.size ?? 64, height: props.size ?? 64, flexShrink: 0, objectFit: "contain" }, props.style]} />}
  </If>;
}

export function OpenBitFunMark(props: Omit<ArtworkProps, "style"> & { motion?: "none" | "breathe"; active?: boolean; ink?: string }) {
  return <View role={props.label ? "image" : undefined} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}>
    <OutlineMark size={props.size ?? 64} ink={props.ink ?? token("color.content.primary")} active={props.active !== false && props.motion === "breathe"} />
  </View>;
}

export function OpenBitFunBrandMotion(props: { size?: number; ink?: string; active?: boolean; label?: string;
  variant?: "flow" | "counter-rotate" | "construction" }) {
  const ink = () => props.ink ?? token("color.content.primary");
  return <View role={props.label ? "image" : undefined} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}>
    <If when={props.variant === "counter-rotate" || props.variant === "construction"} else={<FlowMark size={props.size ?? 192}
      ink={ink()} active={props.active !== false} />}>
      <OutlineMark size={props.size ?? 192} ink={ink()} active={props.active !== false}
        variant={props.variant === "construction" ? "construction" : "counter-rotate"} />
    </If>
  </View>;
}

export function VoiceParticleLogo(props: { size?: number; ink?: string; active?: boolean; label?: string;
  formation?: number; readAudio?: VoiceParticleAudioReader }) {
  return <View role={props.label ? "image" : undefined} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}>
    <VoiceParticleMark size={props.size ?? 160} ink={props.ink ?? token("color.content.primary")} active={props.active !== false}
      formation={props.formation} readAudio={props.readAudio} />
  </View>;
}

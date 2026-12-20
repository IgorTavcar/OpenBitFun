import type { MessageKey } from "./i18n/messages";

export type Artwork = { name: string; label: MessageKey; description: MessageKey; specification?: string; downloads?: readonly { format: string; filename: string }[] };

export const brandResources: readonly Artwork[] = [
  { name: "OpenBitFunSolidMark", label: "design.silverMark", description: "brandAssets.silverDescription", specification: "PNG · 512 × 512",
    downloads: [{ format: "PNG", filename: "openbitfun-silver-mark.png" }] },
  { name: "OpenBitFunAppIcon", label: "design.appIcon", description: "brandAssets.appDescription", specification: "PNG · 512 × 512 / ICO / ICNS",
    downloads: [{ format: "PNG", filename: "openbitfun-app-icon-512.png" }, { format: "ICO", filename: "openbitfun-app-icon.ico" },
      { format: "ICNS", filename: "openbitfun-app-icon.icns" }] },
  { name: "OpenBitFunMark", label: "design.lineMark", description: "brandAssets.outlineDescription", specification: "SVG",
    downloads: [{ format: "SVG", filename: "openbitfun-mark.svg" }] },
  { name: "wordmark", label: "design.wordmark", description: "brandAssets.wordmarkDescription", specification: "PNG · 2172 × 724",
    downloads: [{ format: "PNG", filename: "openbitfun-wordmark.png" }] },
  { name: "OpenBitFunBrandMotion", label: "design.aboutMotion", description: "brandAssets.aboutDescription" },
  { name: "VoiceParticleLogo", label: "design.voiceMotion", description: "brandAssets.voiceDescription" },
];
export const brandScenes = [
  { value: "SubagentHatch", label: "brandAssets.characterMotion" },
  { value: "OpenBitFunMark", label: "brandAssets.breathe" },
  { value: "OpenBitFunBrandMotion", label: "brandAssets.flow" },
  { value: "VoiceParticleLogo", label: "brandAssets.particles" },
] as const;
export const brandChapters = [
  { id: "identity", label: "brandAssets.identityTitle" },
  { id: "motion", label: "design.motion" },
  { id: "characters", label: "brandAssets.charactersTitle" },
] as const;

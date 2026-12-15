// Deterministic subagent character & localized name identity resolver.
// Preserves the versioned v1 FNV-1a pool so persisted sessions keep identical
// robots and names across locales, reloads, and upgrades.

import { characterIds, type CharacterId } from "../../../design-system/packages/nsh-ui/src/brandArtwork";
import { tr } from "./i18n";
import { acpClientIdOf } from "./shared/acpIdentity";

const ACP_SUBAGENT_BRANDS = new Map([
  ["codex", "Codex"],
  ["claude-code", "Claude Code"],
  ["opencode", "OpenCode"],
  ["antigravity", "Antigravity"],
]);

/** Only explicit child types identify a product. Agent aliases are user-defined. */
export function resolveAcpSubagent(...types: (string | null | undefined)[]) {
  for (const type of types) {
    const clientId = acpClientIdOf(type);
    if (!clientId) continue;
    const productId = clientId.toLowerCase();
    const name = ACP_SUBAGENT_BRANDS.get(productId);
    return { clientId, productId: name ? productId : undefined, name };
  }
  return undefined;
}

export const SUBAGENT_AVATAR_CATALOG_VERSION = "subagent-identity-v1";
const SUBAGENT_NAMES_VERSION = "subagent-names-v1";

/** Stable FNV-1a 32-bit hash across renders, locale changes, and clients. */
export function hashSubagentIdentity(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// Keep the exact 30-entry versioned order; explicit literal tr() thunks keep
// static i18n-audit coverage accurate without a dynamic-key allowlist.
const SUBAGENT_NAME_RESOLVERS: readonly (() => string)[] = [
  () => tr("subagentIdentity.names.bouncyBean"),
  () => tr("subagentIdentity.names.cheekyBao"),
  () => tr("subagentIdentity.names.sneakyMochi"),
  () => tr("subagentIdentity.names.zoomingPotato"),
  () => tr("subagentIdentity.names.curiousOtter"),
  () => tr("subagentIdentity.names.discoPenguin"),
  () => tr("subagentIdentity.names.noodleNinja"),
  () => tr("subagentIdentity.names.bubbleBandit"),
  () => tr("subagentIdentity.names.sleepyTaco"),
  () => tr("subagentIdentity.names.pixelRascal"),
  () => tr("subagentIdentity.names.jellyRocket"),
  () => tr("subagentIdentity.names.wobblyPudding"),
  () => tr("subagentIdentity.names.waffleWizard"),
  () => tr("subagentIdentity.names.sneezingDragon"),
  () => tr("subagentIdentity.names.giggleFox"),
  () => tr("subagentIdentity.names.turboSnail"),
  () => tr("subagentIdentity.names.marshmallowPirate"),
  () => tr("subagentIdentity.names.pogoPanda"),
  () => tr("subagentIdentity.names.toastDetective"),
  () => tr("subagentIdentity.names.zigzagDuck"),
  () => tr("subagentIdentity.names.mangoGoblin"),
  () => tr("subagentIdentity.names.biscuitBandit"),
  () => tr("subagentIdentity.names.cometHamster"),
  () => tr("subagentIdentity.names.captainDucky"),
  () => tr("subagentIdentity.names.hiccupSeal"),
  () => tr("subagentIdentity.names.popcornImp"),
  () => tr("subagentIdentity.names.wobbleCorgi"),
  () => tr("subagentIdentity.names.ninjaPeach"),
  () => tr("subagentIdentity.names.cloudHopper"),
  () => tr("subagentIdentity.names.moonBunny"),
];

/** Resolves one of the 20 authored robot characters deterministically from a stable seed. */
export function resolveSubagentAvatarId(identity: string): CharacterId {
  const seed = identity.trim();
  if (!seed) return characterIds[0];
  const hash = hashSubagentIdentity(`${SUBAGENT_AVATAR_CATALOG_VERSION}:avatar:${seed}`);
  return characterIds[hash % characterIds.length] ?? characterIds[0];
}

/** Resolves a localized friendly character name deterministically from a stable seed. */
export function resolveSubagentName(identity: string): string {
  const seed = identity.trim();
  if (!seed) return tr("subagent.unknownAgent");
  const hash = hashSubagentIdentity(`${SUBAGENT_NAMES_VERSION}:${seed}`);
  const resolver = SUBAGENT_NAME_RESOLVERS[hash % SUBAGENT_NAME_RESOLVERS.length];
  return resolver ? resolver() : tr("subagent.unknownAgent");
}

/**
 * Computes an organic normalized motion phase offset in [0, 1) so parallel
 * subagent cards in the same grid never bounce in robotic lockstep.
 */
export function resolveSubagentPhaseOffset(identity: string, index: number): number {
  const base = ((index * 0.23) % 1 + 1) % 1;
  const seed = identity.trim();
  if (!seed) return base;
  const jitter = (hashSubagentIdentity(`subagent-phase:${seed}`) % 100) / 1000;
  return (base + jitter) % 1;
}

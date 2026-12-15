// The companion pet (tauri-gap §1.5, §4.4): the ambient face of the fleet's
// attention on the desktop app. Its settings are this device's
// `app.ai_experience` values (`enable_agent_companion`, `agent_companion_pet`,
// `enable_desktop_cards`), its characters come from `list_agent_companion_pets`
// (built-in sets plus the user's imports), their pictures in a picker from
// `load_agent_companion_pet_still` and the shown pet's frames from
// `load_agent_companion_pet_spritesheet`.
//
// What the pet shows is the fleet's attention state: the first non-empty group the
// backend ranks first in `fleet_attention` (needs you, failed, done), else
// working while the navigator counts running sessions, else rest. So a job
// that needs you on another machine wakes the pet on this one. The store maps
// that state onto a sprite row and draws nothing else into it.

import { computed, signal, untracked } from "nsh";
import {
  attentionGroups,
  attentionReceivedAt,
  attentionView,
  markAllAttentionRead,
  type AttentionEntry,
} from "./attentionStore";
import { errorMessageOf } from "./backendConnection";
import { entryDeviceId, fleetActive, invokeCommand, windowShellId } from "./bridge";
import { fleetDevices, fleetSessionRow, fleetTotals } from "./fleetStore";
import { tr } from "./i18n";
// `sessionStatusStore` must load before `notificationStore`/`state` (`permissionStore` ↔ `state` ↔ `sessionStatusStore` init order).
import { acknowledgedAt, markSessionSeen, statusOfSession, type SessionPromptSummary } from "./sessionStatusStore";
import { markSessionNotificationsRead } from "./notificationStore";
import { deviceContext, isSessionArchived, runningTurns, sessionKey, sessionLastActivityMs, sessions } from "./state";
import { isDeviceOnThisMachine } from "./shared/deviceScope";
import { deviceException, localSessionMarkState, sessionMarkState, type MarkState } from "./ui/fleet";

export const COMPANION_ENABLED_PATH = "app.ai_experience.enable_agent_companion";
export const COMPANION_PET_PATH = "app.ai_experience.agent_companion_pet";
export const DESKTOP_CARDS_ENABLED_PATH = "app.ai_experience.enable_desktop_cards";

/** A pet package as the host lists it (`PetPackage`). */
export interface CompanionPet {
  id: string;
  displayName: string;
  description?: string | null;
  /** `builtin` (ships with the app) or `user` (imported). */
  source: string;
  packagePath: string;
  spritesheetPath: string;
  spritesheetMimeType: string;
  spriteVersionNumber?: number | null;
}

export interface ExternalCompanionPet {
  sourceKey: string;
  fingerprint: string;
  pet: CompanionPet;
  previewDataUrl: string;
  imported: CompanionPet | null;
  copyModified: boolean;
  sourceChanged: boolean;
  builtinId?: string;
}

export interface ExternalCompanionPetCatalog {
  candidates: ExternalCompanionPet[];
  diagnostics: string[];
}

/** Petdex keeps the first nine animation rows stable across sprite v1 and v2. */
export const PET_ROW_FRAMES: ReadonlyArray<number> = [6, 8, 8, 4, 5, 8, 6, 6, 6];
export const PET_COLUMNS = 8;
/** How long one sprite frame shows. */
export const PET_FRAME_MS = 160;

/** The sprite row each attention state plays. */
const ROW_BY_STATE: Partial<Record<MarkState, number>> = {
  idle: 0,
  done: 4,
  failed: 5,
  needs_you: 6,
  waiting: 6,
  working: 7,
  thinking: 8,
};

export function petRows(version: number | null | undefined): number {
  return version === 2 ? 11 : 9;
}

export function petRowFor(state: MarkState): number {
  return ROW_BY_STATE[state] ?? 0;
}

// ── Settings ────────────────────────────────────────────────────────────────

export const companionEnabled = signal<boolean | null>(null);
export const desktopCardsEnabled = signal<boolean | null>(null);
export const selectedPet = signal<CompanionPet | null>(null);
export const companionPets = signal<CompanionPet[] | null>(null);
export const companionNotice = signal("");
export const companionBusy = signal<string | null>(null);

/** The pet and cards live in the native desktop app only. */
export function companionAvailableHere(): boolean {
  return windowShellId() === "nsh-desktop";
}

export function externalCompanionAvailableHere(): boolean {
  return companionAvailableHere() && isDeviceOnThisMachine();
}

function readPet(value: unknown): CompanionPet | null {
  if (!value || typeof value !== "object") return null;
  const pet = value as Partial<CompanionPet>;
  if (typeof pet.id !== "string" || typeof pet.spritesheetPath !== "string") return null;
  return {
    id: pet.id,
    displayName: typeof pet.displayName === "string" ? pet.displayName : pet.id,
    description: pet.description ?? null,
    source: typeof pet.source === "string" ? pet.source : "user",
    packagePath: typeof pet.packagePath === "string" ? pet.packagePath : "",
    spritesheetPath: pet.spritesheetPath,
    spritesheetMimeType: typeof pet.spritesheetMimeType === "string" ? pet.spritesheetMimeType : "image/webp",
    spriteVersionNumber: typeof pet.spriteVersionNumber === "number" ? pet.spriteVersionNumber : null,
  };
}

/** Companion pet & desktop cards belong to this local desktop (`entryDeviceId()`), never a remote peer. */
function localTarget(): { target: string } | undefined {
  if (!fleetActive()) return undefined;
  const entry = entryDeviceId();
  return entry ? { target: entry } : undefined;
}

/** Reads the three settings once more. */
export async function loadCompanionSettings(): Promise<void> {
  const target = localTarget();
  try {
    const [enabled, pet, cards] = await Promise.all([
      invokeCommand<unknown>("get_config", { path: COMPANION_ENABLED_PATH, skipRetryOnNotFound: true }, target),
      invokeCommand<unknown>("get_config", { path: COMPANION_PET_PATH, skipRetryOnNotFound: true }, target),
      invokeCommand<unknown>("get_config", { path: DESKTOP_CARDS_ENABLED_PATH, skipRetryOnNotFound: true }, target),
    ]);
    companionEnabled.set(enabled !== false);
    selectedPet.set(readPet(pet));
    desktopCardsEnabled.set(cards !== false);
  } catch (error) {
    companionNotice.set(errorMessageOf(error));
  }
}

/** Lists the characters (built-in first, as the host orders them). */
export async function loadCompanionPets(): Promise<void> {
  try {
    const answer = await invokeCommand<{ pets?: unknown[] }>("list_agent_companion_pets", {});
    companionPets.set((answer?.pets ?? []).map(readPet).filter((pet): pet is CompanionPet => pet !== null));
  } catch (error) {
    companionPets.set([]);
    companionNotice.set(errorMessageOf(error));
  }
}

/** The reviewed-import version is required before the UI offers a copy action. */
export async function loadExternalCompanionPets(): Promise<ExternalCompanionPetCatalog | null> {
  if (!externalCompanionAvailableHere()) return null;
  const response = await invokeCommand<{
    importOperationsVersion?: number;
    builtinImportVersion?: number;
    external?: { candidates: unknown[]; diagnostics: unknown[] };
  }>("list_agent_companion_pets", { includeExternal: true, builtinImportVersion: 1 }, localTarget());
  if (response?.importOperationsVersion !== 1 || !response.external) return null;
  const { candidates, diagnostics } = response.external;
  if (!Array.isArray(candidates) || !Array.isArray(diagnostics) || !diagnostics.every(value => typeof value === "string")) {
    throw new Error("invalid_response");
  }
  return {
    candidates: candidates.map(candidate => {
      const entry = candidate as Partial<ExternalCompanionPet> | null;
      const pet = readPet(entry?.pet);
      const imported = readPet(entry?.imported);
      if (!entry || !pet?.packagePath || typeof entry.sourceKey !== "string" || !entry.sourceKey
        || typeof entry.fingerprint !== "string" || !entry.fingerprint
        || typeof entry.previewDataUrl !== "string" || !entry.previewDataUrl.startsWith("data:image/png;base64,")
        || (entry.imported != null && !imported?.packagePath)
        || (entry.builtinId != null && (typeof entry.builtinId !== "string" || !entry.builtinId || response.builtinImportVersion !== 1))) {
        throw new Error("invalid_response");
      }
      return { sourceKey: entry.sourceKey, fingerprint: entry.fingerprint, pet, imported,
        previewDataUrl: entry.previewDataUrl, copyModified: entry.copyModified === true,
        sourceChanged: entry.sourceChanged === true, builtinId: entry.builtinId };
    }),
    diagnostics,
  };
}

export async function importReviewedCompanionPet(candidate: ExternalCompanionPet): Promise<void> {
  if (!externalCompanionAvailableHere()) throw new Error("unsupported_context");
  const result = await invokeCommand<unknown>("import_agent_companion_pet_package", {
    path: candidate.pet.packagePath, expectedFingerprint: candidate.fingerprint,
    ...(candidate.builtinId ? { builtinId: candidate.builtinId } : {}),
  }, localTarget());
  if (!readPet(result)?.packagePath) throw new Error("invalid_response");
  await loadCompanionPets();
}

async function write(path: string, value: unknown, busy: string): Promise<boolean> {
  companionBusy.set(busy);
  companionNotice.set("");
  try {
    await invokeCommand<unknown>("set_config", { path, value }, localTarget());
    return true;
  } catch (error) {
    companionNotice.set(errorMessageOf(error));
    return false;
  } finally {
    companionBusy.set(null);
  }
}

export async function setCompanionEnabled(enabled: boolean): Promise<boolean> {
  const saved = await write(COMPANION_ENABLED_PATH, enabled, "enabled");
  if (saved) companionEnabled.set(enabled);
  return saved;
}

export async function setDesktopCardsEnabled(enabled: boolean): Promise<void> {
  if (await write(DESKTOP_CARDS_ENABLED_PATH, enabled, "cards")) desktopCardsEnabled.set(enabled);
}

export async function selectCompanionPet(pet: CompanionPet): Promise<boolean> {
  const selection = {
    id: pet.id,
    displayName: pet.displayName,
    ...(pet.description ? { description: pet.description } : {}),
    source: pet.source,
    packagePath: pet.packagePath,
    spritesheetPath: pet.spritesheetPath,
    spritesheetMimeType: pet.spritesheetMimeType,
    ...(typeof pet.spriteVersionNumber === "number" ? { spriteVersionNumber: pet.spriteVersionNumber } : {}),
  };
  const saved = await write(COMPANION_PET_PATH, selection, `select:${pet.id}`);
  if (saved) selectedPet.set(pet);
  return saved;
}

/** Imports a `.zip` pack the user picked (its bytes, base64). */
export async function importCompanionPetArchive(name: string, base64: string): Promise<void> {
  companionBusy.set("import");
  companionNotice.set("");
  try {
    const pet = readPet(
      await invokeCommand<unknown>("import_agent_companion_pet_package", { path: "", archiveBase64: base64, archiveName: name }),
    );
    await loadCompanionPets();
    if (pet) await selectCompanionPet(pet);
  } catch (error) {
    companionNotice.set(errorMessageOf(error));
  } finally {
    companionBusy.set(null);
  }
}

/** Imports an unpacked Petdex folder on this device. */
export async function importCompanionPetFolder(path: string): Promise<void> {
  companionBusy.set("import");
  companionNotice.set("");
  try {
    const pet = readPet(await invokeCommand<unknown>("import_agent_companion_pet_package", { path }));
    await loadCompanionPets();
    if (pet) await selectCompanionPet(pet);
  } catch (error) {
    companionNotice.set(errorMessageOf(error));
  } finally {
    companionBusy.set(null);
  }
}

export async function deleteCompanionPet(pet: CompanionPet): Promise<void> {
  companionBusy.set(`delete:${pet.id}`);
  companionNotice.set("");
  try {
    await invokeCommand<void>("delete_agent_companion_pet_package", { packagePath: pet.packagePath });
    await loadCompanionPets();
    // The host falls back to its default when the selection is gone.
    if (selectedPet()?.packagePath === pet.packagePath) await loadCompanionSettings();
  } catch (error) {
    companionNotice.set(errorMessageOf(error));
  } finally {
    companionBusy.set(null);
  }
}

// ── Pictures ────────────────────────────────────────────────────────────────

/** Rest-pose stills as data URLs, by package path: a few KB each, read once per run. */
export const petStills = signal<Record<string, string>>({});
export const petStillErrors = signal<Record<string, string>>({});
const loadingStills = new Set<string>();

/** Reads one pet's still through the host. */
export async function loadPetStill(packagePath: string): Promise<void> {
  if (petStills()[packagePath] || loadingStills.has(packagePath)) return;
  loadingStills.add(packagePath);
  try {
    const answer = await invokeCommand<{ mimeType?: string; base64?: string }>("load_agent_companion_pet_still", {
      packagePath,
    });
    if (!answer?.base64) throw new Error("The pet still is empty");
    petStills.set({ ...petStills(), [packagePath]: `data:${answer.mimeType ?? "image/png"};base64,${answer.base64}` });
  } catch (error) {
    petStillErrors.set({ ...petStillErrors(), [packagePath]: errorMessageOf(error) });
  } finally {
    loadingStills.delete(packagePath);
  }
}

// ── Frames ──────────────────────────────────────────────────────────────────

/**
 * Spritesheets as data URLs, by spritesheet path. Only the pet window draws
 * them, so only the chosen pet's is kept (a decoded sheet is about 11 MB).
 */
export const petSheets = signal<Record<string, string>>({});
export const petSheetErrors = signal<Record<string, string>>({});
const loadingSheets = new Set<string>();

/** Reads one spritesheet through the host. */
export async function loadPetSheet(spritesheetPath: string): Promise<void> {
  if (!spritesheetPath || petSheets()[spritesheetPath] || loadingSheets.has(spritesheetPath)) return;
  loadingSheets.add(spritesheetPath);
  try {
    const answer = await invokeCommand<{ mimeType?: string; base64?: string }>("load_agent_companion_pet_spritesheet", {
      spritesheetPath,
    });
    if (!answer?.base64) throw new Error("The spritesheet is empty");
    const next = { [spritesheetPath]: `data:${answer.mimeType ?? "image/webp"};base64,${answer.base64}` };
    const chosen = selectedPet()?.spritesheetPath;
    const kept = chosen ? petSheets()[chosen] : undefined;
    if (chosen && kept) next[chosen] = kept;
    petSheets.set(next);
  } catch (error) {
    petSheetErrors.set({ ...petSheetErrors(), [spritesheetPath]: errorMessageOf(error) });
  } finally {
    loadingSheets.delete(spritesheetPath);
  }
}

/** Frees the spritesheets once no pet is to be shown. */
export function releasePetSheets(): void {
  untracked(() => {
    if (Object.keys(petSheets()).length > 0) petSheets.set({});
  });
}

// ── What the pet shows ───────────────────────────────────────────────────────

/** Maximum number of session bubbles visible at once to the left of the companion pet; more are revealed by scrolling. */
export const MAX_PET_BUBBLES = 2;

export type PetBubbleState = Extract<MarkState, "needs_you" | "working" | "failed" | "done">;

export interface PetSessionBubble {
  /** Stable deduplication key: `${deviceId}/${sessionId}` or `cloud/${conversationId}`. */
  key: string;
  deviceId: string;
  deviceName?: string;
  workspaceId?: string;
  sessionId?: string;
  conversationId?: string;
  title: string;
  state: PetBubbleState;
  prompt?: SessionPromptSummary;
  /** Latest known activity timestamp (ms) used for ordering and read-state checks. */
  activityMs: number;
}

function attentionPrompt(item: AttentionEntry): SessionPromptSummary | undefined {
  const kind = item.prompt?.kind ?? item.kind;
  const detail = item.detail?.trim() || item.prompt?.title;
  if (kind === "permission") return { kind: "permission", detail: item.prompt?.toolName?.trim() || detail };
  if (kind === "question") return { kind: "question", detail };
  return undefined;
}

/** Whether a pet session bubble represents an unread result that can be marked read. */
export function isPetBubbleUnread(bubble: Pick<PetSessionBubble, "state">): boolean {
  return bubble.state === "done" || bubble.state === "failed";
}

interface AcknowledgedAttentionRecord {
  revision: number;
  activityMs: number;
}

const PET_BUBBLE_PRIORITY: Readonly<Record<PetBubbleState, number>> = {
  needs_you: 0,
  working: 1,
  failed: 2,
  done: 3,
};

function toPetBubbleState(mark: MarkState): PetBubbleState | null {
  switch (mark) {
    case "needs_you":
    case "working":
    case "failed":
    case "done":
      return mark;
    default:
      return null;
  }
}

/** Read marks for non-session `fleet_attention` items (e.g. cloud jobs without a session id). */
const acknowledgedAttention = signal<Record<string, AcknowledgedAttentionRecord>>({});

/** Peer devices currently offline, unreachable, or stale (matching sidebar visibility). */
const offlineFleetDeviceIds = computed<Set<string>>(() => {
  const offline = new Set<string>();
  for (const device of fleetDevices()) {
    if (!device.isClientDevice && deviceException(device.state) === "offline") {
      offline.add(device.deviceId);
    }
  }
  return offline;
});

function isOfflineDevice(deviceId: string | null | undefined, offline: ReadonlySet<string>): boolean {
  return Boolean(deviceId && offline.has(deviceId));
}

function isOfflineSessionKey(key: string, offline: ReadonlySet<string>): boolean {
  const sep = key.indexOf("/");
  if (sep <= 0) return false;
  return offline.has(key.slice(0, sep));
}

function attentionItemKey(item: AttentionEntry): string {
  const deviceId = item.source.deviceId ?? "";
  if (item.source.conversationId) return `cloud/${item.source.conversationId}`;
  return `${deviceId}/${item.source.sessionId ?? item.itemId}`;
}

function attentionItemActivityMs(item: AttentionEntry, receivedAt: number): number {
  const deviceId = item.source.deviceId ?? "";
  const sessionId = item.source.sessionId;
  if (sessionId && fleetActive()) {
    const fleetMs = fleetSessionRow(deviceId, sessionId)?.lastActivityMs;
    if (typeof fleetMs === "number" && fleetMs > 0) return fleetMs;
  }
  if (typeof item.ageMs === "number" && Number.isFinite(item.ageMs)) {
    return Math.max(0, (receivedAt || Date.now()) - item.ageMs);
  }
  return 0;
}

function isSessionKeyAcked(
  acked: Record<string, number>,
  key: string,
  activityMs: number,
  bareId?: string,
): boolean {
  const stamp = acked[key] ?? (!fleetActive() && bareId ? acked[bareId] : undefined);
  return stamp !== undefined && activityMs <= stamp;
}

function isAttentionEntryAcked(
  item: AttentionEntry,
  key: string,
  activityMs: number,
  revision: number | undefined,
  acked: Record<string, number>,
  ackedAttention: Record<string, AcknowledgedAttentionRecord>,
): boolean {
  if (item.source.sessionId && isSessionKeyAcked(acked, key, activityMs, item.source.sessionId)) {
    return true;
  }
  const rec = ackedAttention[key];
  if (!rec) return false;
  if (revision !== undefined && revision === rec.revision) return true;
  return activityMs > 0 && activityMs <= rec.activityMs;
}

function hasReachableUnreadAttention(
  offline: ReadonlySet<string>,
  acked: Record<string, number>,
  ackedAttention: Record<string, AcknowledgedAttentionRecord>,
): boolean {
  const revision = attentionView()?.revision;
  const receivedAt = attentionReceivedAt();
  for (const group of attentionGroups()) {
    if (group.id !== "failed" && group.id !== "done") continue;
    for (const item of group.items) {
      if (isOfflineDevice(item.source.deviceId, offline)) continue;
      if (group.id === "failed" && item.unread === false) continue;
      if (group.id === "done" && item.unread !== true) continue;
      const key = attentionItemKey(item);
      const activityMs = attentionItemActivityMs(item, receivedAt);
      if (!isAttentionEntryAcked(item, key, activityMs, revision, acked, ackedAttention)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * All active (running / waiting) and unread sessions across reachable devices
 * in the fleet (and local single-device state), deduplicated and sorted by
 * urgency then recency. Offline/unreachable/stale peer devices are excluded.
 * Up to `MAX_PET_BUBBLES` are visible at once; more are revealed by scrolling.
 */
export const petSessionBubbles = computed<PetSessionBubble[]>(() => {
  const byKey = new Map<string, PetSessionBubble>();
  const acked = acknowledgedAt();
  const ackedAttention = acknowledgedAttention();
  const running = runningTurns();
  const devices = fleetDevices();
  const offline = offlineFleetDeviceIds();
  const multiDevice = devices.length > 1;
  const deviceNames = new Map<string, string>();
  for (const device of devices) {
    deviceNames.set(device.deviceId, device.name);
  }

  const upsert = (next: PetSessionBubble) => {
    const existing = byKey.get(next.key);
    if (!existing) {
      byKey.set(next.key, next);
      return;
    }
    const nextPriority = PET_BUBBLE_PRIORITY[next.state];
    const prevPriority = PET_BUBBLE_PRIORITY[existing.state];
    const state = nextPriority < prevPriority ? next.state : existing.state;
    const title = existing.title || next.title;
    const workspaceId = existing.workspaceId ?? next.workspaceId;
    const deviceName = existing.deviceName ?? next.deviceName;
    const activityMs = Math.max(existing.activityMs, next.activityMs);
    byKey.set(next.key, {
      ...existing,
      ...next,
      prompt: existing.prompt ?? next.prompt,
      state,
      title,
      workspaceId,
      deviceName,
      activityMs,
    });
  };

  // 1. Attention groups (`fleet_attention` / `fleet_prompts`): needs_you, unread failed, unread done.
  const attentionRev = attentionView()?.revision;
  const receivedAt = attentionReceivedAt();
  for (const group of attentionGroups()) {
    for (const item of group.items) {
      let state: PetBubbleState | null = null;
      if (group.id === "needs_you") {
        state = "needs_you";
      } else if (group.id === "failed" && item.unread !== false) {
        state = "failed";
      } else if (group.id === "done" && item.unread === true) {
        state = "done";
      }
      if (!state) continue;
      const deviceId = item.source.deviceId ?? "";
      if (isOfflineDevice(deviceId, offline)) continue;
      const sessionId = item.source.sessionId;
      const conversationId = item.source.conversationId;
      const key = attentionItemKey(item);
      const activityMs = attentionItemActivityMs(item, receivedAt);
      if (
        state !== "needs_you" &&
        isAttentionEntryAcked(item, key, activityMs, attentionRev, acked, ackedAttention)
      ) {
        continue;
      }
      upsert({
        key,
        deviceId,
        deviceName: multiDevice ? (item.deviceName ?? deviceNames.get(deviceId)) : undefined,
        workspaceId: item.source.workspaceId,
        sessionId,
        conversationId,
        title: item.title?.trim() || tr("allSessions.untitled"),
        prompt: state === "needs_you" ? attentionPrompt(item) : undefined,
        state,
        activityMs,
      });
    }
  }

  // 2. Fleet navigator sessions across reachable account devices (running, waiting, unread, failed).
  if (fleetActive()) {
    for (const device of devices) {
      if (offline.has(device.deviceId)) continue;
      for (const workspace of device.workspaces) {
        for (const session of workspace.sessions) {
          if (session.parentSessionId) continue;
          const key = `${device.deviceId}/${session.sessionId}`;
          const activityMs = session.lastActivityMs ?? 0;
          const liveRunning = session.status === "running" || Boolean(running[key]);
          const waiting =
            session.status === "waiting" ||
            (session.needsAttention === true && !session.failed && session.status !== "error");
          const ackedHere = isSessionKeyAcked(acked, key, activityMs, session.sessionId);
          const rawMark: MarkState = waiting
            ? "needs_you"
            : liveRunning
              ? "working"
              : ackedHere
                ? "idle"
                : sessionMarkState(session);
          const state = toPetBubbleState(rawMark);
          if (!state) continue;
          upsert({
            key,
            deviceId: device.deviceId,
            deviceName: multiDevice ? device.name : undefined,
            workspaceId: session.workspaceId || workspace.workspaceId,
            sessionId: session.sessionId,
            title: session.title?.trim() || tr("allSessions.untitled"),
            state,
            activityMs,
          });
        }
      }
    }
  }

  // 3. Local/active device session list (covers non-fleet hosts and immediate live running turns).
  const statusOf = statusOfSession();
  const fallbackDevice = fleetActive() ? deviceContext() : "";
  for (const row of sessions()) {
    if (isSessionArchived(row)) continue;
    const activityMs = sessionLastActivityMs(row) ?? 0;
    const mark = statusOf(row.sessionId, activityMs, row.messageCount, row.deviceId);
    const state = toPetBubbleState(localSessionMarkState(mark?.kind));
    if (!state) continue;
    const deviceId = row.deviceId ?? fallbackDevice;
    if (isOfflineDevice(deviceId, offline)) continue;
    const key = sessionKey(row.sessionId, deviceId);
    upsert({
      key,
      deviceId,
      deviceName: multiDevice && deviceId ? deviceNames.get(deviceId) : undefined,
      workspaceId: row.workspaceId,
      sessionId: row.sessionId,
      title: row.sessionName?.trim() || tr("allSessions.untitled"),
      prompt: mark?.prompt,
      state,
      activityMs,
    });
  }

  return [...byKey.values()].sort(
    (a, b) =>
      PET_BUBBLE_PRIORITY[a.state] - PET_BUBBLE_PRIORITY[b.state] ||
      b.activityMs - a.activityMs ||
      a.key.localeCompare(b.key),
  );
});

/** All unread (`done` / `failed`) session bubbles across reachable devices. */
export const unreadPetBubbles = computed<PetSessionBubble[]>(() =>
  petSessionBubbles().filter(isPetBubbleUnread),
);

/** Marks one unread (`done` / `failed`) session bubble as read on its owning host. */
export function markPetBubbleRead(bubble: PetSessionBubble): void {
  if (!isPetBubbleUnread(bubble)) return;
  if (bubble.sessionId) {
    markSessionSeen(
      bubble.sessionId,
      bubble.activityMs,
      bubble.deviceId || undefined,
      bubble.workspaceId || undefined,
      { observedUnread: true },
    );
    markSessionNotificationsRead(bubble.sessionId);
    return;
  }
  const revision = attentionView()?.revision ?? 0;
  const stamp = Math.max(Date.now(), bubble.activityMs);
  acknowledgedAttention.update(current => ({
    ...current,
    [bubble.key]: { revision, activityMs: stamp },
  }));
  if (!hasReachableUnreadAttention(offlineFleetDeviceIds(), acknowledgedAt(), acknowledgedAttention())) {
    void markAllAttentionRead();
  }
}

/** Marks every unread (`done` / `failed`) session bubble across reachable devices as read. */
export function markAllPetBubblesRead(): void {
  const offline = offlineFleetDeviceIds();
  const unread = unreadPetBubbles();
  const shouldMarkAttention = hasReachableUnreadAttention(offline, acknowledgedAt(), acknowledgedAttention());
  if (unread.length === 0 && !shouldMarkAttention) return;

  const revision = attentionView()?.revision ?? 0;
  const now = Date.now();
  let attentionPatch: Record<string, AcknowledgedAttentionRecord> | null = null;

  for (const bubble of unread) {
    if (bubble.sessionId) {
      markSessionSeen(
        bubble.sessionId,
        bubble.activityMs,
        bubble.deviceId || undefined,
        bubble.workspaceId || undefined,
        { observedUnread: true },
      );
      markSessionNotificationsRead(bubble.sessionId);
    } else {
      attentionPatch ??= {};
      attentionPatch[bubble.key] = {
        revision,
        activityMs: Math.max(now, bubble.activityMs),
      };
    }
  }

  if (attentionPatch) {
    acknowledgedAttention.update(current => ({ ...current, ...attentionPatch }));
  }
  if (shouldMarkAttention) {
    void markAllAttentionRead();
  }
}

/**
 * The fleet's attention as one state across reachable devices: the first
 * non-empty attention group in the backend's order (an unseen item for done and
 * failed), else working while any reachable device runs, else rest.
 */
export const petState = computed<MarkState>(() => {
  const offline = offlineFleetDeviceIds();
  const acked = acknowledgedAt();
  const ackedAttention = acknowledgedAttention();
  const revision = attentionView()?.revision;
  const receivedAt = attentionReceivedAt();
  for (const group of attentionGroups()) {
    const items = group.items.filter(item => !isOfflineDevice(item.source.deviceId, offline));
    if (items.length === 0) continue;
    if (group.id === "needs_you") return "needs_you";
    if (group.id === "failed") {
      const hasUnread = items.some(item => {
        if (item.unread === false) return false;
        const key = attentionItemKey(item);
        const activityMs = attentionItemActivityMs(item, receivedAt);
        return !isAttentionEntryAcked(item, key, activityMs, revision, acked, ackedAttention);
      });
      if (hasUnread) return "failed";
    }
    if (group.id === "done") {
      const hasUnread = items.some(item => {
        if (item.unread !== true) return false;
        const key = attentionItemKey(item);
        const activityMs = attentionItemActivityMs(item, receivedAt);
        return !isAttentionEntryAcked(item, key, activityMs, revision, acked, ackedAttention);
      });
      if (hasUnread) return "done";
    }
  }
  if (petSessionBubbles().some(bubble => bubble.state === "working")) return "working";
  if (offline.size === 0 && (fleetTotals()?.running ?? 0) > 0) return "working";
  if (Object.keys(runningTurns()).some(key => !isOfflineSessionKey(key, offline))) return "working";
  return "idle";
});

export function resetCompanionForTests(): void {
  companionEnabled.set(null);
  desktopCardsEnabled.set(null);
  selectedPet.set(null);
  companionPets.set(null);
  companionNotice.set("");
  companionBusy.set(null);
  acknowledgedAttention.set({});
  petSheets.set({});
  petSheetErrors.set({});
  loadingSheets.clear();
  petStills.set({});
  petStillErrors.set({});
  loadingStills.clear();
}

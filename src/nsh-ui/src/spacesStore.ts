// Spaces (MiniApps) hub state and host IPC operations.

import { computed, signal } from "nsh";
import { backendConnection, fleetActive, invokeCommand, invokeRawCommand, listenEvent, windowShellId, type EventMeta } from "./bridge";
import { currentLocale, localizeHostError, tr } from "./i18n";
import localeContract from "../../shared/i18n/contract/locales.json";
import { isDesktopLocalShell, isRemotePeerContext } from "./shared/deviceScope";
import { isRemoteWorkspace } from "./shared/workspaceUtils";
import { activeWorkspace, deviceContext, startQuickPromptInSession } from "./state";
import { pushToast } from "./ui/overlays";

export interface SpaceMeta {
  id: string;
  name: string;
  description: string;
  icon: string;
  category: string;
  tags: string[];
  version: number;
  createdAt: number;
  updatedAt: number;
  runtimeProfile: string;
  permissions: Record<string, unknown>;
  /** Badge ids the host derives from the manifest (wave 4); `null` on an older host. */
  permissionBadges: string[] | null;
  localized?: Record<string, { name?: string; description?: string; tags?: string[] }>;
}

export interface SpaceSource {
  html: string;
  css: string;
  uiJs: string;
  workerJs: string;
}

export interface SpaceVersionEntry {
  version: string;
  label: string;
}

export interface SpaceDetail extends SpaceMeta {
  source: SpaceSource;
  originalPrompt: string;
  iterationHistory: string[];
}

export type SpaceSourceTab = "html" | "css" | "ui_js" | "worker_js";

export const spaces = signal<SpaceMeta[]>([]);
export const spacesCatalogDevice = signal<string | null>(null);
export const runningSpaceWorkers = signal<string[]>([]);
export const selectedSpaceId = signal<string | null>(null);
export const selectedSpaceDetail = signal<SpaceDetail | null>(null);
export const selectedSpaceVersions = signal<SpaceVersionEntry[]>([]);
export const spaceSourceTab = signal<SpaceSourceTab>("html");
export const spacePrompt = signal("");
export const spacesBusy = signal(false);
export const spaceInspectorBusy = signal(false);
export const spacesError = signal("");
export const confirmingDeleteSpaceId = signal<string | null>(null);
/** True until the first catalogue read of this scope has answered. */
export const spacesInitialLoad = signal(true);
export const spaceCreating = signal(false);

function readStr(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") return val;
  }
  return "";
}

function readNum(obj: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return 0;
}

function normalizeSpaceMeta(raw: Record<string, unknown>): SpaceMeta {
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === "string" && Boolean(t))
    : [];
  const permissions =
    raw.permissions && typeof raw.permissions === "object"
      ? (raw.permissions as Record<string, unknown>)
      : {};
  return {
    id: readStr(raw, "id", "appId", "app_id"),
    name: readStr(raw, "name") || tr("spaces.untitled"),
    description: readStr(raw, "description"),
    icon: readStr(raw, "icon"),
    category: readStr(raw, "category") || "general",
    tags,
    version: readNum(raw, "version") || 1,
    createdAt: readNum(raw, "created_at", "createdAt"),
    updatedAt: readNum(raw, "updated_at", "updatedAt"),
    runtimeProfile: readStr(raw, "runtime_profile", "runtimeProfile") || "compatibility",
    permissions,
    permissionBadges: Array.isArray(raw.permissionBadges)
      ? raw.permissionBadges.filter((id): id is string => typeof id === "string")
      : null,
    localized: normalizeSpaceLocales(raw.i18n),
  };
}

export function normalizeSpaceLocales(raw: unknown): SpaceMeta["localized"] {
  const locales = (raw as { locales?: Record<string, unknown> } | undefined)?.locales;
  if (!locales || typeof locales !== "object" || Array.isArray(locales)) return;
  return Object.fromEntries(Object.entries(locales).flatMap(([locale, entry]) => {
    if (!entry || typeof entry !== "object") return [];
    const value = entry as Record<string, unknown>;
    return [[locale, {
      name: readStr(value, "name") || undefined,
      description: readStr(value, "description") || undefined,
      tags: Array.isArray(value.tags) ? value.tags.filter((tag): tag is string => typeof tag === "string" && !!tag) : undefined,
    }]];
  }));
}

export function localizedSpace(space: Pick<SpaceMeta, "name" | "description" | "tags" | "localized">) {
  const locale = currentLocale();
  const fallbacks = localeContract.locales.find(entry => entry.id === locale)?.contentFallbacks ?? [];
  const candidates = [locale, ...fallbacks].map(key => space.localized?.[key]);
  return {
    name: candidates.find(value => value?.name)?.name ?? space.name,
    description: candidates.find(value => value?.description)?.description ?? space.description,
    tags: candidates.find(value => value?.tags?.length)?.tags ?? space.tags,
  };
}

function normalizeSpaceDetail(raw: Record<string, unknown>): SpaceDetail {
  const meta = normalizeSpaceMeta(raw);
  const srcRaw = (raw.source && typeof raw.source === "object"
    ? raw.source
    : {}) as Record<string, unknown>;
  const aiCtx = (raw.ai_context && typeof raw.ai_context === "object"
    ? raw.ai_context
    : raw.aiContext && typeof raw.aiContext === "object"
      ? raw.aiContext
      : {}) as Record<string, unknown>;
  const iterRaw = aiCtx.iteration_history ?? aiCtx.iterationHistory;
  return {
    ...meta,
    source: {
      html: readStr(srcRaw, "html"),
      css: readStr(srcRaw, "css"),
      uiJs: readStr(srcRaw, "ui_js", "uiJs"),
      workerJs: readStr(srcRaw, "worker_js", "workerJs"),
    },
    originalPrompt: readStr(aiCtx, "original_prompt", "originalPrompt"),
    iterationHistory: Array.isArray(iterRaw)
      ? iterRaw.filter((item): item is string => typeof item === "string")
      : [],
  };
}

function normalizeVersions(raw: unknown): SpaceVersionEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, idx) => {
    if (typeof item === "number") {
      return { version: String(item), label: `v${item}` };
    }
    if (typeof item === "string") {
      return { version: item, label: item.startsWith("v") ? item : `v${item}` };
    }
    const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const ver = readStr(rec, "version", "id") || String(readNum(rec, "version") || idx + 1);
    const label = readStr(rec, "label", "summary") || (ver.startsWith("v") ? ver : `v${ver}`);
    return { version: ver, label };
  });
}

/** The permission badge ids of a space, as the host reported them (`permissionBadges`). */
export function spacePermissionBadges(space: SpaceMeta): string[] {
  if (space.permissionBadges) return space.permissionBadges;
  const listed = spaces().find(item => item.id === space.id)?.permissionBadges;
  return listed ?? [];
}

export const runningWorkerSet = computed(() => new Set(runningSpaceWorkers()));

export const selectedSpaceSourceCode = computed(() => {
  const detail = selectedSpaceDetail();
  if (!detail) return "";
  const tab = spaceSourceTab();
  if (tab === "css") return detail.source.css || `/* ${tr("spaces.noCss")} */`;
  if (tab === "ui_js") return detail.source.uiJs || `// ${tr("spaces.noUiJs")}`;
  if (tab === "worker_js") return detail.source.workerJs || `// ${tr("spaces.noWorkerJs")}`;
  return detail.source.html || `<!-- ${tr("spaces.noHtml")} -->`;
});

type CatalogConnection = ReturnType<typeof backendConnection>;
let catalogConnection: CatalogConnection | null = null;
let spacesRequest: { deviceId: string; connection: CatalogConnection; promise: Promise<void> } | null = null;
let spacesTicket = 0;

export function hasCurrentSpaceCatalog(): boolean {
  return spacesCatalogDevice() === deviceContext() && catalogConnection === backendConnection();
}

export function spaceInCurrentCatalog(appId: string | null | undefined): SpaceMeta | undefined {
  if (!appId || !hasCurrentSpaceCatalog()) return;
  return spaces().find(space => space.id === appId);
}

export function loadSpaces(refresh = false): Promise<void> {
  const deviceId = deviceContext();
  const connection = backendConnection();
  if (!refresh && spacesRequest?.deviceId === deviceId && spacesRequest.connection === connection) return spacesRequest.promise;
  if (spacesCatalogDevice() !== deviceId || catalogConnection !== connection) {
    spacesCatalogDevice.set(null);
    spaces.set([]);
    runningSpaceWorkers.set([]);
    spacesInitialLoad.set(true);
    closeSpaceInspector();
  }
  const promise = readSpaces(deviceId, connection, ++spacesTicket);
  spacesRequest = { deviceId, connection, promise };
  void promise.finally(() => {
    if (spacesRequest?.promise === promise) spacesRequest = null;
  });
  return promise;
}

async function readSpaces(deviceId: string, connection: CatalogConnection, ticket: number): Promise<void> {
  const options = deviceId ? { target: deviceId } : undefined;
  const isCurrent = () => backendConnection() === connection && deviceId === deviceContext() && ticket === spacesTicket;
  spacesBusy.set(true);
  spacesError.set("");
  try {
    const [rawList, rawWorkers] = await Promise.all([
      invokeRawCommand<Array<Record<string, unknown>>>("list_miniapps", {}, options),
      invokeRawCommand<string[]>("miniapp_worker_list_running", {}, options).catch(() => [] as string[]),
    ]);
    if (!isCurrent()) return;
    const normalized = (Array.isArray(rawList) ? rawList : [])
      .map(item => normalizeSpaceMeta(item ?? {}))
      .filter(item => Boolean(item.id));
    spaces.set(normalized);
    catalogConnection = connection;
    spacesCatalogDevice.set(deviceId);
    runningSpaceWorkers.set(Array.isArray(rawWorkers) ? rawWorkers.filter(Boolean) : []);

    const currentId = selectedSpaceId();
    if (currentId && !normalized.some(s => s.id === currentId)) {
      selectedSpaceId.set(null);
      selectedSpaceDetail.set(null);
      selectedSpaceVersions.set([]);
    }
  } catch (error) {
    if (isCurrent()) spacesError.set(error instanceof Error ? error.message : String(error));
  } finally {
    if (isCurrent()) {
      spacesBusy.set(false);
      spacesInitialLoad.set(false);
    }
  }
}

async function refreshRunningWorkers(): Promise<void> {
  const deviceId = deviceContext();
  try {
    const raw = await invokeRawCommand<string[]>("miniapp_worker_list_running", {}, deviceId ? { target: deviceId } : undefined);
    if (deviceId === deviceContext()) runningSpaceWorkers.set(Array.isArray(raw) ? raw.filter(Boolean) : []);
  } catch {
    // An older host without the worker list keeps the last known set.
  }
}

function eventAppId(payload: unknown): string {
  if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    return readStr(rec, "id", "appId", "app_id");
  }
  return "";
}

/**
 * Follows the host's MiniApp catalogue events the way the desktop's catalogue
 * sync does: created / updated / deleted re-read the list, worker restarts and
 * stops move the running set. Returns the unsubscribe.
 */
let spaceEventSubscribers = 0;
let removeSpaceEventListeners: (() => void) | undefined;

export function subscribeSpaceEvents(): () => void {
  if (++spaceEventSubscribers === 1) removeSpaceEventListeners = listenToSpaceEvents();
  return () => {
    if (--spaceEventSubscribers === 0) {
      removeSpaceEventListeners?.();
      removeSpaceEventListeners = undefined;
    }
  };
}

function listenToSpaceEvents(): () => void {
  const fromCurrentDevice = (meta: EventMeta) => !fleetActive() || !meta.origin || meta.origin === deviceContext();
  const reload = (_payload: unknown, meta: EventMeta) => {
    if (fromCurrentDevice(meta)) void loadSpaces(true);
  };
  const offs = [
    listenEvent<unknown>("miniapp-created", reload),
    listenEvent<unknown>("miniapp-updated", reload),
    listenEvent<unknown>("miniapp-deleted", (payload, meta) => {
      if (!fromCurrentDevice(meta)) return;
      const id = eventAppId(payload);
      if (id) runningSpaceWorkers.update(ids => ids.filter(item => item !== id));
      void loadSpaces(true);
    }),
    listenEvent<unknown>("miniapp-worker-restarted", (payload, meta) => {
      if (!fromCurrentDevice(meta)) return;
      const id = eventAppId(payload);
      if (id) {
        runningSpaceWorkers.update(ids => (ids.includes(id) ? ids : [...ids, id]));
      } else {
        void refreshRunningWorkers();
      }
    }),
    listenEvent<unknown>("miniapp-worker-stopped", (payload, meta) => {
      if (!fromCurrentDevice(meta)) return;
      const id = eventAppId(payload);
      if (id) {
        runningSpaceWorkers.update(ids => ids.filter(item => item !== id));
      } else {
        void refreshRunningWorkers();
      }
    }),
  ];
  return () => {
    for (const off of offs) off();
  };
}

let inspectorTicket = 0;

export async function inspectSpace(appId: string): Promise<void> {
  if (!appId) return;
  const ticket = ++inspectorTicket;
  const deviceId = deviceContext();
  const connection = backendConnection();
  const options = deviceId ? { target: deviceId } : undefined;
  const isCurrent = () => backendConnection() === connection && ticket === inspectorTicket &&
    deviceId === deviceContext() && selectedSpaceId() === appId;
  if (selectedSpaceId() !== appId) {
    spaceSourceTab.set("html");
    selectedSpaceDetail.set(null);
    selectedSpaceVersions.set([]);
  }
  selectedSpaceId.set(appId);
  spaceInspectorBusy.set(true);
  spacesError.set("");
  confirmingDeleteSpaceId.set(null);
  try {
    const [detailRaw, versionsRaw] = await Promise.all([
      invokeCommand<Record<string, unknown>>("get_miniapp", { appId }, options),
      invokeRawCommand<Array<number | Record<string, unknown>>>("get_miniapp_versions", {
        appId,
      }, options).catch(() => [] as Array<number | Record<string, unknown>>),
    ]);
    if (!isCurrent()) return;
    selectedSpaceDetail.set(normalizeSpaceDetail(detailRaw ?? {}));
    selectedSpaceVersions.set(normalizeVersions(versionsRaw));
  } catch (error) {
    if (isCurrent()) {
      spacesError.set(error instanceof Error ? error.message : String(error));
    }
  } finally {
    if (isCurrent()) {
      spaceInspectorBusy.set(false);
    }
  }
}

export function closeSpaceInspector(): void {
  inspectorTicket++;
  selectedSpaceId.set(null);
  selectedSpaceDetail.set(null);
  selectedSpaceVersions.set([]);
  confirmingDeleteSpaceId.set(null);
  spaceInspectorBusy.set(false);
}

function spaceCatalogOperation() {
  const deviceId = deviceContext();
  const connection = backendConnection();
  return {
    options: deviceId ? { target: deviceId } : undefined,
    current: () => backendConnection() === connection && catalogConnection === connection &&
      deviceContext() === deviceId && spacesCatalogDevice() === deviceId,
  };
}

export async function stopSpaceWorker(appId: string): Promise<void> {
  const owner = spaceCatalogOperation();
  if (!appId || !owner.current() || spacesBusy()) return;
  spacesBusy.set(true);
  try {
    await invokeRawCommand<unknown>("miniapp_worker_stop", { appId }, owner.options);
    if (!owner.current()) return;
    runningSpaceWorkers.update(ids => ids.filter(id => id !== appId));
    const refreshed = await invokeRawCommand<string[]>("miniapp_worker_list_running", {}, owner.options).catch(
      () => runningSpaceWorkers(),
    );
    if (!owner.current()) return;
    runningSpaceWorkers.set(Array.isArray(refreshed) ? refreshed : []);
    const name = spaces().find(item => item.id === appId)?.name ?? appId;
    const msg = tr("spaces.workerStopped", { name });
    pushToast(msg, "success");
  } catch (error) {
    if (!owner.current()) return;
    const errMsg = error instanceof Error ? error.message : String(error);
    pushToast(localizeHostError(errMsg), "error");
  } finally {
    if (owner.current()) spacesBusy.set(false);
  }
}

export function requestDeleteSpace(appId: string): void {
  confirmingDeleteSpaceId.set(appId);
}

export function cancelDeleteSpace(): void {
  confirmingDeleteSpaceId.set(null);
}

export async function confirmDeleteSpace(appId: string): Promise<boolean> {
  const owner = spaceCatalogOperation();
  if (!appId || !owner.current() || spacesBusy()) return false;
  spacesBusy.set(true);
  try {
    await invokeRawCommand<unknown>("delete_miniapp", { appId }, owner.options);
    if (!owner.current()) return false;
    confirmingDeleteSpaceId.set(null);
    spaces.update(list => list.filter(s => s.id !== appId));
    runningSpaceWorkers.update(ids => ids.filter(id => id !== appId));
    if (selectedSpaceId() === appId) {
      closeSpaceInspector();
    }
    pushToast(tr("spaces.deleted"), "success");
    return true;
  } catch (error) {
    if (!owner.current()) return false;
    const errMsg = error instanceof Error ? error.message : String(error);
    pushToast(localizeHostError(errMsg), "error");
    return false;
  } finally {
    if (owner.current()) spacesBusy.set(false);
  }
}

/**
 * Why "Create with Agent" cannot start here, or "" when it can. The desktop
 * starts MiniApp creation as a Creative session in the active workspace and
 * refuses without a workspace or on a remote one (the Creative toolchain
 * writes MiniApp bundles on this machine).
 */
export function spaceCreationBlockedReason(): string {
  const workspace = activeWorkspace();
  if (!workspace) return tr("spaces.createNoWorkspace");
  if (workspace.workspaceKind === "remote") return tr("spaces.createRemoteUnsupported");
  return "";
}

export async function createSpaceWithAgent(): Promise<void> {
  const prompt = spacePrompt().trim();
  if (spaceCreating()) return;
  const blocked = spaceCreationBlockedReason();
  if (blocked) {
    pushToast(blocked, "error");
    return;
  }
  spaceCreating.set(true);
  try {
    await startQuickPromptInSession(prompt ? tr("spaces.createPrompt", { prompt }) : "", "Creative");
    spacePrompt.set("");
    pushToast(tr("spaces.createStarted"), "success");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushToast(tr("spaces.createFailed", { error: message }), "error");
  } finally {
    spaceCreating.set(false);
  }
}

// Space windows (wave 4 native)

/** Spaces whose window open is in flight. */
export const spaceOpening = signal<string | null>(null);

/**
 * Why a Space cannot open in its own window here, or "" when it can. The
 * window is the desktop's lightweight MiniApp shell on this machine, so it is
 * offered only by a desktop shell over its own backend: never while driving
 * another device or from a browser tab.
 */
export function spaceWindowBlockedReason(): string {
  if (!isDesktopLocalShell()) return tr("spaces.openWindowBrowser");
  if (isRemotePeerContext()) return tr("spaces.openWindowRemote");
  return "";
}

/** Opens a Space in its own window (`miniapp_presentation` `open`, kind `window`). */
export async function openSpaceWindow(appId: string): Promise<void> {
  if (!appId || spaceOpening()) return;
  const blocked = spaceWindowBlockedReason();
  if (blocked) {
    pushToast(blocked, "error");
    return;
  }
  spaceOpening.set(appId);
  try {
    const workspace = activeWorkspace();
    const localWorkspacePath = workspace && !isRemoteWorkspace(workspace) ? workspace.rootPath || null : null;
    await invokeCommand<unknown>("miniapp_presentation", {
      operation: "open",
      appId,
      kind: "window",
      workspacePath: localWorkspacePath,
    });
    void refreshRunningWorkersSoon();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const text = message.startsWith("unsupported_in_native_host")
      ? tr("spaces.openWindowUnsupported", { reason: message.replace(/^unsupported_in_native_host:\s*/, "") })
      : tr("spaces.openWindowFailed", { error: message });
    pushToast(text, "error");
  } finally {
    spaceOpening.set(null);
  }
}

function refreshRunningWorkersSoon(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 1500)).then(() => refreshRunningWorkers());
}

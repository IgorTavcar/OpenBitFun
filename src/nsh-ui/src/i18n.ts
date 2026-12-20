// Reactive i18n runtime for the OpenBitFun NSH frontend.
//
// Owns canonical locale normalization (`zh-CN`, `en-US`, `zh-TW`), reactive
// `currentLocale` signal, `tr(key, params?)` catalog lookup with `{{name}}`
// interpolation, local `Storage` persistence (`openbitfun.nsh.locale.v1`),
// native NSH `setLocale(...)` synchronization, and host language persistence.

import { Storage, signal, type Signal } from "nsh";
import { setLocale as setNshLocale } from "nsh/i18n";
import { getConfig } from "./api";
import { backendConnection, entryDeviceId, fleetActive, invokeCommand } from "./bridge";
import { enUSMessages, type MessageKey } from "./locales/en-US";
import { zhCNMessages } from "./locales/zh-CN";
import { zhTWMessages } from "./locales/zh-TW";

export type AppLocale = "zh-CN" | "en-US" | "zh-TW";
export type { MessageKey };

export interface LocaleDescriptor {
  readonly id: AppLocale;
  readonly label: string;
  readonly nativeName: string;
  readonly shortName: string;
}

/** Persistent NSH-local locale preference key (always stores canonical AppLocale). */
export const LOCALE_STORAGE_KEY = "openbitfun.nsh.locale.v1";

/**
 * Supported OpenBitFun locales in the desktop order defined by
 * `src/shared/i18n/contract/locales.json`.
 */
export const SUPPORTED_LOCALES: ReadonlyArray<LocaleDescriptor> = [
  { id: "zh-CN", label: "简体中文", nativeName: "简体中文", shortName: "中" },
  { id: "en-US", label: "English", nativeName: "English", shortName: "EN" },
  { id: "zh-TW", label: "繁體中文", nativeName: "繁體中文", shortName: "繁" },
];

const CATALOGS: Record<AppLocale, Readonly<Record<MessageKey, string>>> = {
  "en-US": enUSMessages,
  "zh-CN": zhCNMessages,
  "zh-TW": zhTWMessages,
};

/**
 * Fallback chains matching `src/shared/i18n/contract/locales.json`.
 */
const CONTENT_FALLBACKS: Record<AppLocale, ReadonlyArray<AppLocale>> = {
  "en-US": ["en-US"],
  "zh-CN": ["zh-CN", "en-US"],
  "zh-TW": ["zh-TW", "zh-CN", "en-US"],
};

/**
 * Synchronously seeds the starting locale in browser realms from URL `?lang=`,
 * persisted `localStorage` (`openbitfun.nsh.locale.v1` or NSH-prefixed key), or
 * `navigator.languages`, eliminating the English-to-localized flash on frame 0.
 * Non-DOM headless test runtimes keep the deterministic `"en-US"` default.
 */
function readSyncInitialLocale(): AppLocale {
  const fromUrl = readUrlLocaleOverride();
  if (fromUrl) return fromUrl;
  const scope = globalThis as {
    window?: unknown;
    document?: unknown;
    localStorage?: {
      length?: number;
      getItem?(key: string): string | null;
      key?(index: number): string | null;
    };
    navigator?: { languages?: ReadonlyArray<string>; language?: string };
  };
  if (typeof scope.window === "undefined" || typeof scope.document === "undefined") {
    return "en-US";
  }
  try {
    const ls = scope.localStorage;
    if (ls && typeof ls.getItem === "function") {
      const direct = normalizeLocale(ls.getItem(LOCALE_STORAGE_KEY));
      if (direct) return direct;
      if (typeof ls.length === "number" && typeof ls.key === "function") {
        const suffix = `:${LOCALE_STORAGE_KEY}`;
        for (let i = 0; i < ls.length; i += 1) {
          const key = ls.key(i);
          if (key && key.endsWith(suffix)) {
            const parsed = normalizeLocale(ls.getItem(key));
            if (parsed) return parsed;
          }
        }
      }
    }
  } catch {
    // Restricted storage access: fall back to navigator language.
  }
  try {
    const nav = scope.navigator;
    const candidates = Array.isArray(nav?.languages) && nav.languages.length > 0
      ? nav.languages
      : nav?.language
        ? [nav.language]
        : [];
    for (const candidate of candidates) {
      const parsed = normalizeLocale(candidate);
      if (parsed) return parsed;
    }
  } catch {
    // Restricted navigator access.
  }
  return "en-US";
}

/** Reactive active locale. Reading `tr(...)` inside JSX subscribes to this signal. */
export const currentLocale: Signal<AppLocale> = signal<AppLocale>(readSyncInitialLocale());

export type LocalePersistedListener = (
  locale: AppLocale,
  persistedApp?: Record<string, unknown>,
) => void;

const localePersistedListeners = new Set<LocalePersistedListener>();

/**
 * Subscribes to explicit locale changes so stores such as `settingsStore` can
 * keep their in-memory `app` config cache aligned without circular imports.
 */
export function onAppLocalePersisted(listener: LocalePersistedListener): () => void {
  localePersistedListeners.add(listener);
  return () => {
    localePersistedListeners.delete(listener);
  };
}

function notifyLocalePersisted(locale: AppLocale, persistedApp?: Record<string, unknown>): void {
  for (const listener of [...localePersistedListeners]) {
    try {
      listener(locale, persistedApp);
    } catch {
      // Never let one observer block locale persistence.
    }
  }
}

/**
 * Normalizes canonical locale IDs and input-boundary aliases (`zh`, `zh-Hans`,
 * `zh-Hant`, `zh-HK`, `zh-MO`, `en`, underscore variants, and BCP 47 subtags)
 * into a canonical OpenBitFun `AppLocale`, or `null` when unrecognized.
 */
export function normalizeLocale(raw: unknown): AppLocale | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/_/g, "-");
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();

  if (
    lower === "zh-tw" ||
    lower === "zh-hant" ||
    lower === "zh-hk" ||
    lower === "zh-mo" ||
    lower.startsWith("zh-hant-") ||
    lower.startsWith("zh-tw-") ||
    lower.startsWith("zh-hk-") ||
    lower.startsWith("zh-mo-")
  ) {
    return "zh-TW";
  }

  if (
    lower === "zh" ||
    lower === "zh-cn" ||
    lower === "zh-hans" ||
    lower === "zh-sg" ||
    lower.startsWith("zh-hans-") ||
    lower.startsWith("zh-cn-") ||
    lower.startsWith("zh-sg-") ||
    lower.startsWith("zh-")
  ) {
    return "zh-CN";
  }

  if (lower === "en" || lower === "en-us" || lower.startsWith("en-")) {
    return "en-US";
  }

  return null;
}

/** Returns the display metadata for the given locale (or the active locale). */
export function localeMeta(locale: AppLocale = currentLocale()): LocaleDescriptor {
  return SUPPORTED_LOCALES.find(entry => entry.id === locale) ?? SUPPORTED_LOCALES[1];
}

function interpolate(
  template: string,
  params?: Record<string, string | number>,
): string {
  if (!params) return template;
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined) {
      return String(params[name]);
    }
    return match;
  });
}

/** Translates a catalog key for an explicit locale (non-reactive). */
export function trForLocale(
  locale: AppLocale,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  const chain = CONTENT_FALLBACKS[locale] ?? CONTENT_FALLBACKS["en-US"];
  for (const candidate of chain) {
    const value = CATALOGS[candidate][key];
    if (typeof value === "string") {
      return interpolate(value, params);
    }
  }
  return interpolate(enUSMessages[key] ?? key, params);
}

/**
 * Translates `key` in the active locale with optional `{{name}}` interpolation.
 * Reactive: reading `tr(...)` inside JSX bindings repaints automatically when
 * `currentLocale` changes.
 */
export function tr(
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  return trForLocale(currentLocale(), key, params);
}

function applyNativeLocale(locale: AppLocale): void {
  try {
    setNshLocale(locale);
  } catch {
    // Headless test runtimes or older hosts may not wire native setLocale.
  }
  try {
    const doc = (
      globalThis as {
        document?: { documentElement?: { lang?: string } };
      }
    ).document;
    if (doc?.documentElement) {
      doc.documentElement.lang = locale;
    }
  } catch {
    // Non-DOM realm.
  }
}

/** Reads `?lang=` or `?locale=` from `location.search` when running in a web browser realm. */
function readUrlLocaleOverride(): AppLocale | null {
  try {
    const loc = (globalThis as { location?: { search?: string } }).location;
    const search = typeof loc?.search === "string" ? loc.search : "";
    if (!search || (!search.includes("lang=") && !search.includes("locale="))) return null;
    const query = search.startsWith("?") ? search.slice(1) : search;
    for (const pair of query.split("&")) {
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      const k = decodeURIComponent(pair.slice(0, eq)).trim().toLowerCase();
      if (k !== "lang" && k !== "locale") continue;
      const v = decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, " "));
      const parsed = normalizeLocale(v);
      if (parsed) return parsed;
    }
  } catch {
    // Ignore malformed query string or restricted realm.
  }
  return null;
}

let localeMutationVersion = 0;
let localeReadVersion = 0;
let localeWriteInFlight: Promise<boolean> | null = null;
let localeStorageWrite = Promise.resolve();
export const appLocaleSaving = signal(false);

function storeLocale(locale: AppLocale): Promise<void> {
  try {
    const ls = (globalThis as { localStorage?: { setItem?(k: string, v: string): void } }).localStorage;
    ls?.setItem?.(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Restricted browser storage; NSH Storage below still persists.
  }
  localeStorageWrite = localeStorageWrite
    .then(() => Storage.setItem(LOCALE_STORAGE_KEY, locale))
    .catch(() => undefined);
  return localeStorageWrite;
}

/**
 * Synchronizes the active UI locale from a host-reported value without writing
 * back to the host. Ignores unrecognized or empty values.
 */
export function syncLocaleFromHost(raw: unknown): void {
  const canonical = normalizeLocale(raw);
  if (!canonical) return;
  localeMutationVersion += 1;
  if (currentLocale() !== canonical) {
    currentLocale.set(canonical);
  }
  applyNativeLocale(canonical);
}

async function readHostLocale(): Promise<AppLocale | null> {
  try {
    const current = normalizeLocale(await invokeCommand<unknown>("i18n_get_current_language"));
    if (current) return current;
  } catch {
    // Older hosts expose the preference through config only.
  }

  const entry = entryDeviceId();
  if (fleetActive() && !entry) return null;
  const target = entry ? { target: entry } : undefined;
  try {
    const leaf = await getConfig("app.language", true, target);
    const parsed = normalizeLocale(leaf);
    if (parsed) return parsed;
  } catch {
    // Some older hosts only return the parent document.
  }

  try {
    const appConfig = await getConfig("app", true, target);
    return appConfig && typeof appConfig === "object"
      ? normalizeLocale((appConfig as Record<string, unknown>).language) : null;
  } catch {
    return null;
  }
}

/**
 * Boots or reconciles the active UI locale from URL override (`?lang=`),
 * persisted `Storage` (`openbitfun.nsh.locale.v1`), and host `app.language`.
 * Safe against concurrent `setAppLocale(...)` calls: an explicit switch during
 * boot always wins.
 */
export async function loadAppLocale(opts?: { forceHost?: boolean }): Promise<AppLocale> {
  const connection = backendConnection();
  const readVersion = ++localeReadVersion;
  if (localeWriteInFlight) await localeWriteInFlight;
  const startVersion = localeMutationVersion;
  const canApply = () => backendConnection() === connection && localeReadVersion === readVersion
    && localeMutationVersion === startVersion;
  if (!canApply()) return currentLocale();

  if (!opts?.forceHost) {
    const urlLocale = readUrlLocaleOverride();
    if (urlLocale) {
      if (canApply()) {
        currentLocale.set(urlLocale);
        applyNativeLocale(urlLocale);
      }
      return currentLocale();
    }

    try {
      const stored = await Storage.getItem(LOCALE_STORAGE_KEY);
      if (!canApply()) return currentLocale();
      const parsedStored = normalizeLocale(stored);
      if (parsedStored) {
        currentLocale.set(parsedStored);
        applyNativeLocale(parsedStored);
        return parsedStored;
      }
    } catch {
      // Storage unavailable: proceed to host config.
    }
  }

  const hostLocale = await readHostLocale();
  if (!canApply()) return currentLocale();
  if (hostLocale) {
    currentLocale.set(hostLocale);
    applyNativeLocale(hostLocale);
    void storeLocale(hostLocale);
    return hostLocale;
  }

  applyNativeLocale(currentLocale());
  return currentLocale();
}

/**
 * Switches the active UI locale immediately, syncs NSH native widgets,
 * persists to local `Storage`, and (unless `persistHost: false`) asks the host
 * to keep it through `i18n_set_language`. Resolves `false` when the host did not.
 */
export async function setAppLocale(
  locale: string,
  opts?: { persistHost?: boolean },
): Promise<boolean> {
  const canonical = normalizeLocale(locale);
  if (!canonical || appLocaleSaving()) return false;

  appLocaleSaving.set(true);
  const work = saveAppLocale(canonical, opts?.persistHost !== false);
  localeWriteInFlight = work;
  try {
    return await work;
  } finally {
    localeWriteInFlight = null;
    appLocaleSaving.set(false);
  }
}

async function saveAppLocale(canonical: AppLocale, persistHost: boolean): Promise<boolean> {
  const connection = backendConnection();
  localeMutationVersion += 1;
  currentLocale.set(canonical);
  applyNativeLocale(canonical);

  await storeLocale(canonical);

  if (!persistHost) {
    notifyLocalePersisted(canonical);
    return true;
  }

  // `i18n_set_language` owns the language: the host validates the locale,
  // stores `app.language` as a leaf and applies its runtime effects. It is
  // controller-local, so the change stays on this machine. No whole `app` document is read or written back from here.
  let persisted = true;
  try {
    if (backendConnection() !== connection) return false;
    await invokeCommand("i18n_set_language", { language: canonical });
  } catch {
    // The UI already switched; the caller says the host did not keep it.
    persisted = false;
  }
  if (persisted && backendConnection() === connection) {
    notifyLocalePersisted(canonical);
    return true;
  }
  return false;
}

function extractRawErrorMessage(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw === "string") return raw.trim();
  if (raw instanceof Error) return raw.message.trim();
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    for (const key of ["message", "error", "detail", "reason"]) {
      const value = rec[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }
  return String(raw).trim();
}

// Legacy hosts return diagnostics as text. A number inside a path, token count,
// or identifier is not evidence of an HTTP response.
function hasHttpStatus(text: string, status: number): boolean {
  const match = /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?\s*[:=]?\s*)([45]\d\d)\b/i.exec(text)
    ?? /^\s*([45]\d\d)(?=\s|$|:)/.exec(text);
  return match?.[1] === String(status);
}

export function isAuthRequiredError(raw: unknown): boolean {
  const text = extractRawErrorMessage(raw);
  if (hasHttpStatus(text, 403) || hasHttpStatus(text, 407)) return false;
  return hasHttpStatus(text, 401) || /\b(?:not logged in|not signed in|unauthori[sz]ed|unauthenticated|authentication (?:required|failed)|auth required|login required|sign[- ]?in required|requires authentication|requires login|account session missing|invalid[ _]api[ _]key|incorrect api key|invalid_token)\b/i.test(text);
}

type ErrorSource = "service" | "account" | "model" | "mcp" | "ssh";

interface HostErrorRule {
  readonly key: MessageKey;
  readonly match: RegExp;
  readonly stripGeneric: RegExp;
}

const HOST_ERROR_RULES: ReadonlyArray<HostErrorRule> = [
  {
    key: "error.peerOffline",
    match:
      /\b(?:peer(?: is)? offline|device(?: is)? offline|target(?: is)? offline|peer unreachable)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|peer(?: is)? offline|device(?: is)? offline|target(?: is)? offline|peer unreachable)(?:\b|$)/gi,
  },
  {
    key: "error.connectionRefused",
    match: /\b(?:connection refused|econnrefused)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|tcp connect error|connect error|connection refused|econnrefused|os error \d+)(?:\b|$)/gi,
  },
  {
    key: "error.timedOut",
    match: /\b(?:timed out|timeout|etimedout|deadline exceeded)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|operation|request|connection|timed out|timeout|etimedout|deadline exceeded|os error \d+)(?:\b|$)/gi,
  },
  {
    key: "error.permissionDenied",
    match: /\b(?:permission denied|access(?: is)? denied|eacces|eperm)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|permission denied|access(?: is)? denied|eacces|eperm|os error \d+)(?:\b|$)/gi,
  },
  {
    key: "error.commandNotFound",
    match:
      /\b(?:command not found|program not found|executable file not found|is not recognized as an internal or external command)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|command not found|program not found|executable file not found|is not recognized as an internal or external command|os error \d+)(?:\b|$)/gi,
  },
  {
    key: "error.networkError",
    match:
      /\b(?:network error|failed to fetch|network is unreachable|no route to host|connection reset|econnreset|enotfound|dns error|name or service not known|nodename nor servname|broken pipe)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|network error|failed to fetch|network is unreachable|no route to host|connection reset(?: by peer)?|econnreset|enotfound|dns error|name or service not known|nodename nor servname(?: provided, or not known)?|broken pipe|os error \d+)(?:\b|$)/gi,
  },
  {
    key: "error.notFound",
    match: /\b(?:no such file or directory|enoent|cannot find the (?:file|path) specified)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|no such file or directory|enoent|cannot find the (?:file|path) specified|os error \d+)(?:\b|$)/gi,
  },
  {
    key: "error.rateLimited",
    match:
      /\b(?:rate limit(?:ed| exceeded)?|too many requests)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|http|status|429|rate limit(?:ed| exceeded)?|too many requests)(?:\b|$)/gi,
  },
  {
    key: "error.serviceUnavailable",
    match:
      /\b(?:service unavailable|bad gateway|gateway timeout)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|http|status|502|503|504|service unavailable|bad gateway|gateway timeout)(?:\b|$)/gi,
  },
  {
    key: "error.unsupported",
    match: /\b(?:not supported|unsupported|not implemented|unknown command)\b/i,
    stripGeneric:
      /(?:^|\b)(?:error|failed|not supported|unsupported|not implemented|unknown command)(?:\b|$)/gi,
  },
];

function hasConcreteErrorDetail(text: string, stripGeneric: RegExp): boolean {
  const remainder = text
    .replace(stripGeneric, " ")
    .replace(/[():,.;\-_\s]+/g, " ")
    .trim();
  return remainder.length >= 3;
}

const EXACT_STORE_MESSAGE_KEYS: Readonly<Record<string, MessageKey>> = {
  "the saved model binding could not be restored. check its configuration before using this model.": "settings.models.bindingUnavailable",
  "custom request body must be a valid json object": "settings.models.invalidRequestBody",
  "enter a telegram bot token first": "error.connectorTelegramTokenRequired",
  "telegram bot configured and connected": "error.connectorTelegramConnected",
  "enter both feishu app id and app secret": "error.connectorFeishuCredentialsRequired",
  "feishu bot configured and connected": "error.connectorFeishuConnected",
  "bot connection stopped": "error.connectorBotStopped",
  "wechat qr login ready": "error.connectorWechatQrReady",
  "wechat bot connected": "error.connectorWechatConnected",
  "no dispatch target is available from this host": "error.dispatchNoTarget",
  "a remote target needs the workspace path on that host": "error.dispatchPathRequired",
  "a job needs a prompt": "error.dispatchPromptRequired",
  "cancel requested": "error.dispatchCancelRequested",
  "the target rewrote the event log; replaying it": "error.dispatchLogReplaying",
  rejected: "error.dispatchRejected",
  approved: "error.dispatchApproved",
  "a message needs text": "error.dispatchMessageRequired",
  "sent to the running turn": "error.dispatchSentSteering",
  "next turn started": "error.dispatchNextTurnStarted",
  "result synced": "error.dispatchResultSynced",
  "saved the service auth": "error.webSearchSavedAuth",
  "saved the service endpoint": "error.webSearchSavedEndpoint",
  "saved the credential id": "error.webSearchSavedCredentialId",
  "saved the key": "error.webSearchSavedKey",
  "removed the key": "error.webSearchRemovedKey",
  "a key is needed for this provider": "error.webSearchKeyNeeded",
  "the host stores no value yet; these are its defaults.": "error.hostDefaultsNotice",
  "paste a configuration first": "error.mcpPasteConfigFirst",
  saved: "error.mcpJsonSaved",
  "unsaved changes": "error.mcpJsonUnsaved",
  "not saved": "error.mcpJsonNotSaved",
  "staged all changes": "error.gitStagedAll",
};

const WEB_SEARCH_PROVIDER_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  "exa (free mcp)": "settings.webSearch.providerExaFree",
  exa_mcp_free: "settings.webSearch.providerExaFree",
  "exa search api": "settings.webSearch.providerExaApi",
  exa_search_api: "settings.webSearch.providerExaApi",
  tavily: "settings.webSearch.providerTavily",
  parallel: "settings.webSearch.providerParallel",
  octen: "settings.webSearch.providerOcten",
  deepseek: "settings.webSearch.providerDeepseek",
  keenable: "settings.webSearch.providerKeenable",
  "your own http service": "settings.webSearch.providerHttp",
  openbitfun_search_http: "settings.webSearch.providerHttp",
};

function localizeStoreMessage(locale: AppLocale, text: string): string | null {
  const exactKey = EXACT_STORE_MESSAGE_KEYS[text.toLowerCase()];
  if (exactKey) {
    return trForLocale(locale, exactKey);
  }

  const savedWebSearch = /^Saved\s+(.+)$/i.exec(text);
  if (savedWebSearch) {
    const rawTarget = savedWebSearch[1].trim();
    const providerKey = WEB_SEARCH_PROVIDER_LABEL_KEYS[rawTarget.toLowerCase()];
    if (providerKey) {
      return trForLocale(locale, "settings.notice.savedField", {
        label: trForLocale(locale, providerKey),
      });
    }
    if (/^(?:exa|openbitfun)$/i.test(rawTarget)) {
      return trForLocale(locale, "settings.notice.savedField", { label: rawTarget });
    }
    return trForLocale(locale, "error.fileSaved", { name: rawTarget });
  }

  const createdItem = /^Created\s+(.+)$/i.exec(text);
  if (createdItem) {
    return trForLocale(locale, "error.fileCreated", { name: createdItem[1].trim() });
  }

  const renamedItem = /^Renamed to\s+(.+)$/i.exec(text);
  if (renamedItem) {
    return trForLocale(locale, "error.fileRenamed", { name: renamedItem[1].trim() });
  }

  const stagedFile = /^Staged\s+(.+)$/i.exec(text);
  if (stagedFile) {
    return trForLocale(locale, "error.gitStagedFile", { path: stagedFile[1].trim() });
  }

  const unstagedCount = /^Unstaged\s+(\d+)\s+files$/i.exec(text);
  if (unstagedCount) {
    return trForLocale(locale, "error.gitUnstagedCount", { count: unstagedCount[1] });
  }

  const unstagedFile = /^Unstaged\s+(.+)$/i.exec(text);
  if (unstagedFile) {
    return trForLocale(locale, "error.gitUnstagedFile", { path: unstagedFile[1].trim() });
  }

  const checkedOut = /^Checked out\s+(.+)$/i.exec(text);
  if (checkedOut) {
    return trForLocale(locale, "error.gitCheckedOut", { branch: checkedOut[1].trim() });
  }

  const submittedTo = /^Submitted to\s+(.+)$/i.exec(text);
  if (submittedTo) {
    return trForLocale(locale, "error.dispatchSubmittedTo", { target: submittedTo[1].trim() });
  }

  const syncedCommit = /^Synced\s+([A-Za-z0-9._-]+)$/i.exec(text);
  if (syncedCommit) {
    return trForLocale(locale, "error.dispatchSyncedCommit", { commit: syncedCommit[1] });
  }

  return null;
}

/**
 * The fleet layer's refusals (`"<prefix>: <detail>"`), which name device ids
 * and wire reasons, never anything a person reads: a device whose network is
 * off, a verb that needs the network, a device that cannot be reached.
 */
function localizeFleetRefusal(locale: AppLocale, text: string): string | null {
  const prefix = /^\s*(fleet_unavailable|fleet_device_offline)\s*:/.exec(text)?.[1];
  if (!prefix) return null;
  if (prefix === "fleet_unavailable") return trForLocale(locale, "error.fleetUnavailable");
  if (/\(device_network_off\)/.test(text)) return trForLocale(locale, "error.fleetNetworkOff");
  return trForLocale(locale, "error.fleetDeviceOffline");
}

function localizeSshHandshakeDisconnect(locale: AppLocale, text: string): string | null {
  if (!/SSH handshake failed:\s*(?:HandlerError\("Disconnect"\)|Disconnect)/i.test(text)) {
    return null;
  }
  const targetMatch = /^\s*target\s+([^\s]+)\s+SSH handshake failed/i.exec(text);
  if (targetMatch?.[1]) {
    return trForLocale(locale, "ssh.handshakeDisconnectedWithTarget", {
      target: targetMatch[1],
    });
  }
  return trForLocale(locale, "ssh.handshakeDisconnected");
}

function localizeDockerError(locale: AppLocale, text: string): string | null {
  const executable = /^Failed to start local Docker executable '(.+)'$/.exec(text);
  if (executable) return trForLocale(locale, "ssh.dockerCliUnavailable", { path: executable[1] });
  if (/\b(?:permission denied|access(?: is)? denied|eacces|eperm)\b/i.test(text)) return null;
  if (
    /failed to connect to the docker API|Cannot connect to the Docker daemon|docker\.sock.*no such file or directory|Is the docker daemon running/i.test(
      text,
    )
  ) {
    return trForLocale(locale, "ssh.dockerUnavailable");
  }
  return null;
}

function unwrapAcpProtocolText(text: string): string {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^(?:Service error:\s*)+/i, "");
  cleaned = cleaned.replace(/^ACP protocol error:\s*/i, "");
  const jsonStart = cleaned.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(cleaned.slice(jsonStart)) as Record<string, unknown>;
      const detail = typeof parsed.details === "string" ? parsed.details
        : typeof parsed.message === "string" ? parsed.message
          : typeof parsed.error === "string" ? parsed.error : "";
      if (detail.trim()) {
        const prefix = cleaned.slice(0, jsonStart).trim().replace(/:$/, "").trim();
        const isGenericPrefix = !prefix || /^(?:internal error|invalid request)$/i.test(prefix);
        cleaned = isGenericPrefix ? detail.trim() : `${prefix}: ${detail.trim()}`;
      }
    } catch {
      // Fall through to raw cleaned string.
    }
  }
  return cleaned;
}

function localizeAcpError(locale: AppLocale, rawText: string): string | null {
  const isAcpText =
    /ACP|thread_active_writer|already has an active writer|Cannot change this thread's model provider|Codex session is in use by another/i.test(rawText);
  if (!isAcpText) return null;
  const unwrapped = unwrapAcpProtocolText(rawText);
  if (/The ACP conversation changed|The active ACP agent (?:has )?changed|An ACP handoff requires an external agent/i.test(unwrapped)) {
    return trForLocale(locale, "sessions.handoffStale");
  }
  if (/An ACP agent handoff requires a workspace|Cannot resolve the workspace for this ACP conversation|This ACP conversation belongs to a different workspace/i.test(unwrapped)) {
    return trForLocale(locale, "sessions.handoffWorkspace");
  }
  const restore = unwrapped.match(/Restore the unfinished conversation with (.+) before switching ACP agents/i);
  if (restore) return trForLocale(locale, "sessions.handoffRestore", { name: restore[1]! });
  if (/The saved ACP agent binding is unreadable/i.test(unwrapped)) {
    return trForLocale(locale, "sessions.handoffUnreadable");
  }

  const providerMatch = unwrapped.match(
    /Cannot change this thread's model provider from [`'"]?([^`'"\s]+)[`'"]? to [`'"]?([^`'"\s]+)[`'"]? on resume/i,
  );
  if (providerMatch) {
    return trForLocale(locale, "error.acpResumeProviderMismatch", {
      from: providerMatch[1]!,
      to: providerMatch[2]!,
    });
  }

  if (/thread_active_writer|already has an active writer|in use by another .*client/i.test(unwrapped)) {
    return trForLocale(locale, "error.acpResumeWriterBusy");
  }

  const exitMatch = unwrapped.match(
    /ACP client ['"]([^'"]+)['"] exited before initialization completed(?::\s*([\s\S]+))?/i,
  );
  if (exitMatch) {
    const summary = trForLocale(locale, "error.acpStartupExited", { name: exitMatch[1]! });
    const detail = (exitMatch[2] ?? "").trim();
    return detail ? trForLocale(locale, "error.withDetail", { summary, detail }) : summary;
  }

  if (/does not support resuming or loading a saved session/i.test(unwrapped)) {
    return trForLocale(locale, "error.acpResumeUnsupported");
  }

  const emptyResponseMatch = unwrapped.match(
    /ACP client ['"]([^'"]+)['"] finished without a response(?:\s*\(model:\s*([^)]+)\))?/i,
  );
  if (emptyResponseMatch) {
    const name = emptyResponseMatch[1]!;
    const model = (emptyResponseMatch[2] ?? "").trim();
    return model
      ? trForLocale(locale, "error.acpEmptyResponseWithModel", { name, model })
      : trForLocale(locale, "error.acpEmptyResponse", { name });
  }

  if (unwrapped !== rawText.trim() && /ACP protocol error/i.test(rawText)) {
    return unwrapped;
  }
  return null;
}

function localizeHostErrorForLocale(locale: AppLocale, raw: unknown, source: ErrorSource): string {
  const text = extractRawErrorMessage(raw);
  if (!text) return "";

  if (text.includes("miniapp_inline (another OpenBitFun host owns MiniApps for this profile")) {
    return trForLocale(locale, "spaces.p4.profileBusy");
  }
  if (/Failed to delete (?:persisted )?session: (?:session_in_use: )?Session is already open for writing:/i.test(text)) {
    return trForLocale(locale, "sessions.deleteWriterBusy");
  }
  const acpError = localizeAcpError(locale, text);
  if (acpError !== null) return acpError;
  const fleetRefusal = localizeFleetRefusal(locale, text);
  if (fleetRefusal !== null) return fleetRefusal;

  const sshDisconnect = localizeSshHandshakeDisconnect(locale, text);
  if (sshDisconnect !== null) return sshDisconnect;

  const dockerUnavailable = localizeDockerError(locale, text);
  if (dockerUnavailable !== null) return dockerUnavailable;

  const storeTranslated = localizeStoreMessage(locale, text);
  if (storeTranslated !== null) {
    return storeTranslated;
  }

  if (hasHttpStatus(text, 407) || /\bproxy authentication required\b/i.test(text)) {
    return trForLocale(locale, "error.proxyAuth");
  }
  if (hasHttpStatus(text, 403) || /\bforbidden\b/i.test(text)) {
    return trForLocale(locale, source === "model" ? "review.recovery.permission" : "error.serviceForbidden");
  }
  if (source === "ssh" && /permission denied\s*\((?:publickey|password|keyboard-interactive)/i.test(text)) {
    return trForLocale(locale, "error.sshAuth");
  }
  if (text.includes("This model uses an unsupported authentication method")) return trForLocale(locale, "settings.models.unsupportedAuth");
  // The host declares this reason for a model a media image service generates with.
  if (text.includes("This model is configured as an image service")) {
    return trForLocale(locale, "settings.models.imageServiceModel");
  }
  if (isAuthRequiredError(text)) {
    if (source === "service" && /^authentication failed\s+\S/i.test(text)) return text;
    const key: MessageKey = source === "account" ? "error.authRequired"
      : source === "model" ? "settings.models.providerAuthFailed"
      : source === "mcp" ? "settings.mcp.remoteAuthRequired"
      : source === "ssh" ? "error.sshAuth" : "error.serviceAuth";
    return trForLocale(locale, key);
  }
  if (source === "model" && hasHttpStatus(text, 402)) return trForLocale(locale, "review.recovery.billing");
  if (source === "model" && hasHttpStatus(text, 404)) return trForLocale(locale, "settings.models.endpointNotFound");
  if (hasHttpStatus(text, 429)) return trForLocale(locale, "error.rateLimited");

  if ([502, 503, 504].some(status => hasHttpStatus(text, status))) return trForLocale(locale, "error.serviceUnavailable");
  for (const rule of HOST_ERROR_RULES) {
    if (!rule.match.test(text)) continue;
    const summary = trForLocale(locale, rule.key);
    if (!hasConcreteErrorDetail(text, rule.stripGeneric)) {
      return summary;
    }
    if (locale === "en-US") {
      return text;
    }
    return trForLocale(locale, "error.withDetail", { summary, detail: text });
  }

  return text;
}

/**
 * Localizes common raw Rust/backend/network error strings and known English
 * store notices in the active UI locale while preserving concrete technical
 * diagnostics (hostnames, file paths, command names, or unrecognized errors).
 * Reactive inside JSX bindings.
 */
export function localizeHostError(raw: unknown, source: ErrorSource = "service"): string {
  return localizeHostErrorForLocale(currentLocale(), raw, source);
}

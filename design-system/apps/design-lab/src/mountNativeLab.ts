import "@openbitfun/theme-openbitfun/default.css";
import "./lab-fonts.css";
import { resolveDesignLabLocale, translateFromCatalog } from "./i18n/core.mjs";
import { messages, type MessageKey } from "./i18n/messages";
import { applyLocale, normalizeAppearance, readAppearance, readLocale, saveAppearance } from "./labPreferences";
import { getNativePage, routeHash } from "./labRouting";
import { filterSearch, searchDestinations } from "./labSearch";
import type { LabAppearance, NativeLabBoot, NativeLabState, NativeSearchResult } from "./nativeLabContract";
import { editableTokenCatalog } from "./token-editor/catalog";
import { loadTokenDrafts, persistTokenDrafts } from "./token-editor/draftStorage";
import { canWriteTokenSource, downloadTokenDraft, saveTokenSource } from "./token-editor/tokenBrowser";
import type { TokenDrafts } from "./token-editor/model";

const messagePrefixes = /^(app|design|nav|theme|settings|language|search|gettingStarted|resources|foundations|colors|tokens|effect|components|brand|brandAssets|subagentIp|subagentMotion|patterns|detail|meta|component|preview|flowChat|runtimeCards|colorPicker|splitView|setupWizard|thinkingIndicator|voice)\./u;
const messageKeys = (Object.keys(messages["en-US"]) as MessageKey[]).filter(key => messagePrefixes.test(key));

function createBrowserHost() {
  let appearance = readAppearance();
  let locale = readLocale();
  let destinations = searchDestinations((key, params) => translateFromCatalog(messages, locale, key, params));
  let fullscreenWanted = false;
  let fullscreenOwner = false;
  document.addEventListener("fullscreenchange", () => {
    if (!fullscreenOwner || document.fullscreenElement) return;
    fullscreenOwner = false;
    fullscreenWanted = false;
    window.dispatchEvent(new Event("openbitfun-lab-exit-fullscreen"));
  });

  function state(): NativeLabState {
    const root = document.documentElement;
    root.setAttribute("data-openbitfun-design-system-root", "");
    root.dataset.colorScheme = appearance.colorScheme;
    root.dataset.contrast = appearance.contrast;
    root.dataset.density = appearance.density;
    root.style.colorScheme = appearance.colorScheme;
    applyLocale(locale);
    const computed = getComputedStyle(root);
    return {
      appearance, locale, drafts: Object.keys(loadTokenDrafts()).length,
      text: Object.fromEntries(messageKeys.map(key => [key, messages[locale][key]])),
      tokens: Object.fromEntries(editableTokenCatalog.map(entry => [entry.name, computed.getPropertyValue(entry.cssVariable).trim()])),
    };
  }

  async function fullscreen(value: boolean) {
    fullscreenWanted = value;
    if (!value) {
      if (fullscreenOwner && document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      return;
    }
    if (document.fullscreenElement || !document.documentElement.requestFullscreen) return;
    try { await document.documentElement.requestFullscreen(); }
    catch { return; }
    fullscreenOwner = document.fullscreenElement === document.documentElement;
    if (!fullscreenWanted && fullscreenOwner) await document.exitFullscreen().catch(() => {});
  }

  return (name: string, args: { hash?: string; query?: string; appearance?: Partial<LabAppearance>; locale?: string; text?: string;
    drafts?: TokenDrafts; filename?: string; fullscreen?: boolean }) => {
    switch (name) {
      case "lab.load": {
        const url = new URL(location.href);
        const page = getNativePage(url.hash);
        url.hash = "";
        return { url: url.href, page, hash: location.hash, tokenDrafts: loadTokenDrafts(), state: state() } satisfies NativeLabBoot;
      }
      case "lab.appearance":
        appearance = normalizeAppearance(args.appearance ?? null);
        saveAppearance(appearance);
        return state();
      case "lab.locale": {
        const next = resolveDesignLabLocale(args.locale);
        if (next && next !== locale) {
          locale = next;
          destinations = searchDestinations((key, params) => translateFromCatalog(messages, locale, key, params));
        }
        return state();
      }
      case "lab.tokens.status": return canWriteTokenSource();
      case "lab.tokens.update":
        persistTokenDrafts(args.drafts ?? {});
        return null;
      case "lab.tokens.save": return saveTokenSource(args.drafts ?? {});
      case "lab.tokens.download":
        downloadTokenDraft(args.drafts ?? {});
        return null;
      case "lab.tokens.scope":
        if (args.hash && /^#tokens(?:\/[^/]+)?$/u.test(args.hash) && args.hash !== location.hash) {
          if (getNativePage(args.hash) === "tokens") {
            window.history.replaceState(window.history.state, "", args.hash);
            window.dispatchEvent(new HashChangeEvent("hashchange"));
          } else location.hash = args.hash;
        }
        return null;
      case "lab.search":
        return filterSearch(destinations, args.query ?? "").map(({ detail, icon, label, route }): NativeSearchResult => ({
          detail, icon, label, hash: routeHash(route),
        }));
      case "lab.navigate":
        if (args.hash?.startsWith("#")) {
          if (args.hash === location.hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
          else location.hash = args.hash;
        }
        return null;
      case "lab.copy":
        if (typeof args.text !== "string") throw new Error("Clipboard text is required");
        return navigator.clipboard.writeText(args.text);
      case "lab.brand.download":
        return import("./assets/brandDownloads").then(({ downloadBrandAsset }) => downloadBrandAsset(args.filename));
      case "lab.fullscreen": return fullscreen(Boolean(args.fullscreen));
      default:
        throw new Error(`Unknown Design Lab host command ${name}`);
    }
  };
}

type BrowserCall = ReturnType<typeof createBrowserHost>;
type CallEvent = CustomEvent<{
  name: string;
  args: Parameters<BrowserCall>[1];
  resolve(value: ReturnType<BrowserCall>): void;
  reject(error: unknown): void;
}>;

export async function mountNativeLab() {
  const runtime = new URL(`${import.meta.env.BASE_URL}nsh-lab/index.html`, location.href);
  const response = await fetch(runtime);
  if (!response.ok) throw new Error(`Design Lab runtime: HTTP ${response.status}`);
  const shell = new DOMParser().parseFromString(await response.text(), "text/html");
  const app = shell.getElementById("app");
  const status = shell.getElementById("status");
  const manifest = shell.getElementById("nsh-app");
  const fetches = shell.getElementById("nsh-fetch");
  const prefetch = shell.querySelector<HTMLScriptElement>("script[src]:not([type])");
  const start = shell.querySelector<HTMLScriptElement>('script[type="module"][src]');
  if (!app || !status || !manifest || !fetches || !prefetch || !start) throw new Error("Incomplete Design Lab runtime");

  const call = createBrowserHost();
  window.addEventListener("openbitfun-design-lab-call", event => {
    event.preventDefault();
    const { name, args, resolve, reject } = (event as CallEvent).detail;
    try { resolve(call(name, args)); }
    catch (error) { reject(error); }
  });

  const base = document.createElement("base");
  base.href = new URL("./", runtime).href;
  document.head.prepend(base);
  for (const link of shell.querySelectorAll('link[rel="stylesheet"],link[rel="modulepreload"]')) {
    document.head.append(link);
  }
  document.head.append(fetches);
  document.getElementById("root")?.replaceWith(app, status, manifest);
  await appendScript(prefetch);
  await appendScript(start);
}

function appendScript(source: HTMLScriptElement) {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    if (source.type) script.type = source.type;
    script.src = source.getAttribute("src")!;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Design Lab runtime script did not load: ${script.src}`));
    document.head.append(script);
  });
}

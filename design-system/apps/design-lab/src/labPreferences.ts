import { resolveDesignLabLocale, resolveFirstDesignLabLocale, type DesignLabLocale } from "./i18n/core.mjs";
import type { LabAppearance } from "./nativeLabContract";

const localeKey = "openbitfun.design-lab.locale";
const appearanceKey = "openbitfun.design-lab.appearance";

export function readLocale(): DesignLabLocale {
  let saved: string | null = null;
  try { saved = localStorage.getItem(localeKey); }
  catch { /* Preferences can still follow the address and browser. */ }
  const browserLocales = typeof navigator === "undefined" ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];
  return resolveDesignLabLocale(saved)
    ?? resolveDesignLabLocale(new URLSearchParams(globalThis.location?.search).get("lang"))
    ?? resolveFirstDesignLabLocale(browserLocales, "en-US");
}

export function applyLocale(locale: DesignLabLocale) {
  document.documentElement.lang = locale;
  document.documentElement.dir = "ltr";
  try { localStorage.setItem(localeKey, locale); }
  catch { /* The current page still uses the selected locale. */ }
}

export function readAppearance(): LabAppearance {
  try {
    const value: Partial<LabAppearance> | null = JSON.parse(sessionStorage.getItem(appearanceKey) ?? "null");
    return normalizeAppearance(value);
  } catch {
    return normalizeAppearance(null);
  }
}

export function normalizeAppearance(value: Partial<LabAppearance> | null): LabAppearance {
  return {
    colorScheme: value?.colorScheme === "dark" ? "dark" : "light",
    contrast: value?.contrast === "high" ? "high" : "standard",
    density: value?.density === "comfortable" || value?.density === "touch" ? value.density : "compact",
  };
}

export function saveAppearance(appearance: LabAppearance) {
  try { sessionStorage.setItem(appearanceKey, JSON.stringify(appearance)); }
  catch { /* The current page still uses the selected appearance. */ }
}

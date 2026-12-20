import { themes } from '@openbitfun/theme-openbitfun';
import { defaultMarketLocale, resolveMarketLocale, type Locale } from './i18n';
import { isTheme, resolveTheme, THEME_STORAGE_KEY, type Theme } from './theme';

export function initialLocale(): Locale {
  const requested = resolveMarketLocale(new URLSearchParams(window.location.search).get('locale'));
  if (requested) return requested;
  let stored: string | null = null;
  try { stored = localStorage.getItem('openbitfun-market-locale'); } catch { /* Storage can be blocked in an auth popup. */ }
  return resolveMarketLocale(stored) ?? resolveMarketLocale(navigator.language) ?? defaultMarketLocale;
}

export function applyLocale(locale: Locale) {
  document.documentElement.lang = locale;
  try { localStorage.setItem('openbitfun-market-locale', locale); } catch { /* Keep the selected language in memory. */ }
}

export function replaceLocale(locale: Locale) {
  const url = new URL(window.location.href);
  url.searchParams.set('locale', locale);
  window.history.replaceState(null, '', url);
}

function readStoredTheme(): string | null {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.setAttribute('data-openbitfun-design-system-root', '');
  root.dataset.colorScheme = theme;
  root.dataset.contrast = 'standard';
  root.dataset.density = 'comfortable';
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', String(themes[theme]['color.surface.canvas']));
}

export function initialTheme(): Theme {
  const documentTheme = document.documentElement.dataset.theme ?? null;
  if (isTheme(documentTheme)) return documentTheme;

  return resolveTheme(
    readStoredTheme(),
    window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
}

export function watchTheme(onChange: (theme: Theme) => void) {
  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const handleSystemThemeChange = (event: MediaQueryListEvent) => {
    if (!isTheme(readStoredTheme())) onChange(event.matches ? 'dark' : 'light');
  };
  const handleStorageChange = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY) onChange(resolveTheme(event.newValue, mediaQuery.matches));
  };
  mediaQuery.addEventListener('change', handleSystemThemeChange);
  window.addEventListener('storage', handleStorageChange);
  return () => {
    mediaQuery.removeEventListener('change', handleSystemThemeChange);
    window.removeEventListener('storage', handleStorageChange);
  };
}

export function saveTheme(theme: Theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // The in-memory preference still applies when storage is unavailable.
  }
}

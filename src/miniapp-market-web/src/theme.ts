export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'openbitfun-market-theme';

export function isTheme(value: string | null): value is Theme {
  return value === 'light' || value === 'dark';
}

export function resolveTheme(storedTheme: string | null, systemPrefersDark: boolean): Theme {
  return isTheme(storedTheme) ? storedTheme : systemPrefersDark ? 'dark' : 'light';
}

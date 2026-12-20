import type { Locale } from './i18n';
import { dateFormatterAtLocale } from '../../shared/i18n/formatDate';
import { numberFormatterAtLocale } from '../../shared/i18n/formatNumber';

const numberFormatters = new Map<Locale, ReturnType<typeof numberFormatterAtLocale>>();

export function formatCompactNumber(value: number, locale: Locale): string {
  let format = numberFormatters.get(locale);
  if (!format) {
    format = numberFormatterAtLocale(locale);
    numberFormatters.set(locale, format);
  }
  return format(value, {
    notation: 'compact',
    maximumFractionDigits: 1,
  });
}

export function formatMarketDate(timestamp: number, locale: Locale): string {
  return dateFormatterAtLocale(locale)(new Date(timestamp * 1000), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatMarketDateTime(timestamp: number, locale: Locale): string {
  return dateFormatterAtLocale(locale)(new Date(timestamp * 1000), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

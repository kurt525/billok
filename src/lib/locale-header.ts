import { defaultLocale, type Locale } from '@/lib/russian-locale';

export const LOCALE_HEADER = 'x-locale';

export function localeFromHeader(value: string | null): Locale {
  void value;
  return defaultLocale;
}

export function localeHeaders(): Record<string, string> {
  return typeof document === 'undefined' ? {} : { [LOCALE_HEADER]: defaultLocale };
}

// BillOK has one fixed display language; never derive it from a request.
export const defaultLocale = 'ru' as const;
export type Locale = typeof defaultLocale;

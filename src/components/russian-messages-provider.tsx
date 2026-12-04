'use client';

import { IntlProvider } from 'use-intl';
import { defaultLocale } from '@/lib/russian-locale';
import { russianMessages } from '@/lib/russian-messages';

export function RussianMessagesProvider({ children }: { children: React.ReactNode }) {
  return (
    <IntlProvider locale={defaultLocale} messages={russianMessages}>
      {children}
    </IntlProvider>
  );
}

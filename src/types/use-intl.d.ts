// Types every dictionary key against the single Russian catalog.
import type admin from '../../messages/ru/admin.json';
import type auth from '../../messages/ru/auth.json';
import type common from '../../messages/ru/common.json';
import type dashboard from '../../messages/ru/dashboard.json';
import type expenses from '../../messages/ru/expenses.json';
import type errors from '../../messages/ru/errors.json';
import type groups from '../../messages/ru/groups.json';
import type settings from '../../messages/ru/settings.json';
import type split from '../../messages/ru/split.json';
import type splits from '../../messages/ru/splits.json';

declare module 'use-intl' {
  interface AppConfig {
    Messages: {
      admin: typeof admin;
      auth: typeof auth;
      common: typeof common;
      dashboard: typeof dashboard;
      expenses: typeof expenses;
      errors: typeof errors;
      groups: typeof groups;
      settings: typeof settings;
      split: typeof split;
      splits: typeof splits;
    };
  }
}

// Minimal message catalogue: `t(key, params)` with `{name}` substitution and a
// fallback to zh-CN for keys missing in another locale. The React binding is a
// context so the whole tree re-renders on a locale change.

import { createContext, useContext } from "react";

import type { Locale } from "../../shared/settings";
import { en } from "./en";
import { zhCN } from "./zh-CN";
import type { MessageKey } from "./zh-CN";

export type { MessageKey };

const CATALOGUES: Record<Locale, Record<MessageKey, string>> = { "zh-CN": zhCN, en };

export type Params = Record<string, string | number>;

export function translate(locale: Locale, key: MessageKey, params?: Params): string {
  const template = CATALOGUES[locale]?.[key] ?? zhCN[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

export interface I18n {
  locale: Locale;
  t(key: MessageKey, params?: Params): string;
}

export function makeI18n(locale: Locale): I18n {
  return { locale, t: (key, params) => translate(locale, key, params) };
}

export const I18nContext = createContext<I18n>(makeI18n("zh-CN"));

export function getLocale(): Locale {
  return typeof document === "undefined" ? "zh-CN" : ((document.documentElement.lang as Locale) || "zh-CN");
}

export function useT(): I18n["t"] {
  return useContext(I18nContext).t;
}

export function useLocale(): Locale {
  return useContext(I18nContext).locale;
}

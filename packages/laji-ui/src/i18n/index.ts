// Message catalogue for the chat components shared by the VS Code webview and
// the desktop renderer. The host decides the locale: the extension passes
// `vscode.env.language` through `<html lang>`, the desktop passes its own
// setting through `WebviewI18nProvider`. Keys missing in a locale fall back to
// English so a partial translation never shows a raw key.

import { createContext, createElement, useContext, useMemo } from "react";
import type { ReactNode } from "react";

import { en } from "./en";
import type { MessageKey } from "./en";
import { zhCN } from "./zh-CN";

export type { MessageKey };

export type WebviewLocale = "en" | "zh-CN";

const CATALOGUES: Record<WebviewLocale, Partial<Record<MessageKey, string>>> = { en, "zh-CN": zhCN };

export type Params = Record<string, string | number>;

export interface WebviewI18n {
  locale: WebviewLocale;
  t(key: MessageKey, params?: Params): string;
  /** Count-aware lookup: `<key>.one` for exactly one, `<key>.other` otherwise; `{n}` is substituted. */
  tn(key: string, n: number, params?: Params): string;
}

/** BCP 47 tag (e.g. `zh-cn`, `zh-Hans`, `en-US`) → supported locale; anything not Chinese is English. */
export function resolveWebviewLocale(tag: string | null | undefined): WebviewLocale {
  return /^zh\b/i.test(tag ?? "") ? "zh-CN" : "en";
}

export function translate(locale: WebviewLocale, key: MessageKey, params?: Params): string {
  const template = CATALOGUES[locale][key] ?? en[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

export function makeWebviewI18n(locale: WebviewLocale): WebviewI18n {
  const t: WebviewI18n["t"] = (key, params) => translate(locale, key, params);
  return {
    locale,
    t,
    tn: (key, n, params) => t(`${key}.${n === 1 ? "one" : "other"}` as MessageKey, { n, ...params }),
  };
}

export const WebviewI18nContext = createContext<WebviewI18n>(makeWebviewI18n("en"));

export function WebviewI18nProvider({ locale, children }: { locale: WebviewLocale; children: ReactNode }) {
  const value = useMemo(() => makeWebviewI18n(locale), [locale]);
  return createElement(WebviewI18nContext.Provider, { value }, children);
}

export function useI18n(): WebviewI18n {
  return useContext(WebviewI18nContext);
}

export function useT(): WebviewI18n["t"] {
  return useContext(WebviewI18nContext).t;
}

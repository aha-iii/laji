/** Main-process copy aligned with `@laji/ui` catalogues (no React). */
import {
  resolveWebviewLocale,
  translate,
  type MessageKey,
  type Params,
} from "@laji/ui/i18n/index.ts";

export function mainT(locale: string | undefined, key: MessageKey, params?: Params): string {
  return translate(resolveWebviewLocale(locale), key, params);
}

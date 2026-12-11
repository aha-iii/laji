import type { MessageKey } from "./i18n";

/**
 * 配色变体的显示名，三层回落：
 * 皮肤包自报（accentNames）→ 内置译名表 → 原始 id。
 *
 * 第三层是必要的：t() 遇到没登记过的 key 会把 key 原文吐回来
 * （`translate` 里 `?? key`），直接拿去渲染就成了 `settings.skin.accent.xxx`；
 * 而装上去的包往往比 app 里的译名表新（新配色先出现在包里）。
 */
export function accentLabel(
  accent: string,
  pack: { accentNames?: Record<string, string> } | undefined,
  t: (key: MessageKey) => string,
): string {
  const declared = pack?.accentNames?.[accent];
  if (declared) return declared;
  const key = `settings.skin.accent.${accent}` as MessageKey;
  const translated = t(key);
  return translated === key ? accent : translated;
}

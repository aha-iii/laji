import type { WorkbenchSkinPackage } from "../types";

/**
 * paper 皮肤「纸墨」：暖白纸面 + 墨色强调，从默认皮肤拷贝出来的一套浅色方案。
 *
 * 走"只换变量"路线：纸面 / 墨色由 `--paper-*` 一组变量驱动，三个变体只改强调色，
 * 因此三套配色共享同一份样式（同一份纸底、同一套灰度）。
 *
 * 变体：墨（ink，默认）/ 赭（sepia）/ 石（slate），data-skin-accent 切换。
 *
 * 强制浅色：纸墨配色不可能在暗色下成立，声明 `theme: "light"` 让整壳恒亮，
 * 否则 `[data-theme="light"]` 那批硬编码白底会与暗色正文打架（同 whale-pond 的教训）。
 */
export const paperSkin: WorkbenchSkinPackage = {
  id: "paper",
  accents: ["ink", "sepia", "slate"],
  stylesheet: "paper/paper.css",
  theme: "light",
};

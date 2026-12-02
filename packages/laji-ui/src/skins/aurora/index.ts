import type { WorkbenchSkinPackage } from "../types";

/**
 * aurora —— 清透玻璃皮肤。
 *
 * 走"只换变量"路线：调色板由 `--au-h`（主色 hue）与 `--au-h2`（渐变尾 hue）
 * 两个数字驱动，四个变体各自只改这两个数，配合 `data-skin-accent` 切换，
 * 因此四套配色共享同一份样式，几百行不用复制四遍。
 *
 * 四个变体对应设置页里的粉 / 蓝 / 绿 / 紫，第一个（pink）为默认。
 */
export const auroraSkin: WorkbenchSkinPackage = {
  id: "aurora",
  accents: ["sakura", "sky", "mint", "lilac"],
  stylesheet: "aurora/aurora.css",
};

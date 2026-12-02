import type { WorkbenchSkinPackage } from "../types";

/**
 * mystic 皮肤「天机阁」：玄学命理主题。
 * 换骨层皮肤：sessionView（会话页问卦流）+ sidebar（卦摊）双槽位，
 * 配套组件在 apps/laji-agent/src/renderer/components/mystic/。
 *
 * 配色变体：玄金（默认）/ 朱砂 / 紫微，data-skin-accent 切换。
 * 设计原型：本包 prototype.html。
 */
export const mysticSkin: WorkbenchSkinPackage = {
  id: "mystic",
  accents: ["xuanjin", "zhusha", "ziwei"],
  stylesheet: "mystic/mystic.css",
};

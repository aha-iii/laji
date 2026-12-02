import type { WorkbenchSkinPackage } from "../types";

/**
 * food 皮肤「知味馆」：美食后厨主题。
 * 换骨层皮肤：sessionView（会话页点菜流）+ sidebar（灶摊）双槽位，
 * 配套组件在 apps/laji-agent/src/renderer/components/food/。
 *
 * 配色变体：炭火（默认）/ 青瓷 / 辣子，data-skin-accent 切换。
 * 侧栏主打「今天吃什么」盲盒：18 道家常加权随机（家常70/解馋25/犒劳5）。
 * 设计原型：本包根目录 prototype.html。
 */
export const foodSkin: WorkbenchSkinPackage = {
  id: "food",
  accents: ["tanhuo", "qingci", "lazi"],
  stylesheet: "food/food.css",
};

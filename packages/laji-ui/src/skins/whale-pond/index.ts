import type { WorkbenchSkinPackage } from "../types";

/**
 * whale-pond 皮肤「鲸池」：深海底景 + 玻璃面板。
 *
 * 配套 dsh-whale-pond 视觉插件（鲸 / 光点 / 洋流 canvas）：插件把画布挂在
 * body 下 `position:fixed; z-index:-1`，本皮肤负责让结构容器透明把海透出来；
 * 没有插件时透出的是皮肤自带的深海底色，不会露出白底。
 *
 * 无配色变体（配色由插件控制台管）。
 */
export const whalePondSkin: WorkbenchSkinPackage = {
  id: "whale-pond",
  accents: [],
  stylesheet: "whale-pond/whale-pond.css",
  // 深海底色：浅色主题下那批 `[data-theme="light"]` 硬编码白底会把侧栏选中项、
  // 发送键、插件卡片压成白底白字（2026-10-30 实测），所以整壳固定暗色。
  theme: "dark",
};

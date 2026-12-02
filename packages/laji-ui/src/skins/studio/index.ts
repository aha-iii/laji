import type { WorkbenchSkinPackage } from "../types";

/**
 * studio 皮肤「创造模式」：换骨为主、换皮做底。
 *
 * 结构与内置皮肤不同 —— 会话页上方多一条工作台页签，侧栏换成工作台列表，
 * 但**会话本身仍是内置 ChatView**（同一棵 React 树、同一份 props），
 * 因此对话 / 工具 / 审批 / 附件 / 技能 / 历史全都是现成的，没有第二套实现。
 *
 * 没有配色变体：它靠既有 `--laji-*` 语义变量存活，深浅色都跟随用户主题，
 * 所以不声明 `theme`（一旦强制，浅色硬编码规则会与暗色正文打架）。
 *
 * 组件实现留在 apps 层（`renderer/studio/`），由 `session-skins.ts` 组装；
 * 与 terminal 的分工一致：包只声明元数据与样式表位置。
 */
export const studioSkin: WorkbenchSkinPackage = {
  id: "studio",
  accents: [],
  stylesheet: "studio/studio.css",
};

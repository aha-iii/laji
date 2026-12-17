/**
 * 皮肤包聚合入口。
 *
 * 只导出元数据，不在这里 `import "*.css"`：样式装配固定在渲染进程的
 * `main.tsx`（那里已经集中管理样式顺序），皮肤样式必须排在内置样式之后才能覆盖。
 */

export type { WorkbenchSkinId, WorkbenchSkinPackage, SkinAccent } from "./types";
export { auroraSkin } from "./aurora";
export { terminalSkin } from "./terminal";
export { mysticSkin } from "./mystic";
export { foodSkin } from "./food";
export { whalePondSkin } from "./whale-pond";
export { studioSkin } from "./studio";
export { glassSkin } from "./glass";

import { afterglowSkin } from "./afterglow";
import { auroraSkin } from "./aurora";
import { mysticSkin } from "./mystic";
import { foodSkin } from "./food";
import { terminalSkin } from "./terminal";
import { whalePondSkin } from "./whale-pond";
import { studioSkin } from "./studio";
import { glassSkin } from "./glass";
import type { WorkbenchSkinPackage } from "./types";

/**
 * 已接入样式的皮肤包。`default` 是内置样式本身，不在列表里。
 * 与 `settings.ts` 的 `WORKBENCH_SKINS`（已启用项）一一对应，
 * 由 `test/skin-packages.test.ts` 锁住。
 */
export const SKIN_PACKAGES: readonly WorkbenchSkinPackage[] = [
  afterglowSkin,
  terminalSkin,
  auroraSkin,
  mysticSkin,
  foodSkin,
  whalePondSkin,
  studioSkin,
  glassSkin,
];

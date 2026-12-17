/**
 * 皮肤包契约。
 *
 * 一个皮肤包可以是两层里的任意一层或两层：
 *
 *   1. **换皮**（`stylesheet`）—— 一段作用域在 `:root[data-workbench-skin="<id>"]`
 *      下的样式表，重定义语义变量（`--laji-*` / `--nd-*`）与变量表达不了的特征。
 *   2. **换骨**（`sessionView`）—— 一整棵会话页组件树，自己排顶栏 / 侧栏 / 消息流 /
 *      Composer。签名为 `SessionViewProps`，与内置 `ChatView` 完全等价。
 *
 * 只提供 `stylesheet` 时布局与内置实现一致；提供 `sessionView` 时由 `App.tsx`
 * 直接渲染该组件，不挂载内置 `ChatView`。两者可以同时存在（组件树 + 配套样式）。
 */

import type { ComponentType } from "react";
import type { SessionViewProps } from "../session-view-types";

/**
 * 已注册的皮肤 id。
 *
 * 必须与 `apps/laji-agent/src/shared/settings.ts` 的 `WorkbenchSkin` 保持一致；
 * `test/state.test.ts` 里有一条断言锁住这个集合。
 */
export type WorkbenchSkinId =
  | "default"
  | "afterglow"
  | "terminal"
  | "mystic"
  | "food"
  | "aurora"
  | "whale-pond"
  | "studio"
  | "glass";

/** 皮肤自带的配色变体名，第一个为默认。 */
export type SkinAccent = string;

export interface WorkbenchSkinPackage {
  /** 与设置字段 `workbenchSkin` 的取值相同。 */
  id: WorkbenchSkinId;
  /** 该皮肤支持的配色变体；空数组表示没有变体。 */
  accents: readonly SkinAccent[];
  /** 配套样式表相对于本包的路径；纯组件包可省略。 */
  stylesheet?: string;
  /**
   * 整壳主题（`data-theme`）。声明后 App / EditorApp 会覆盖用户主题解析。
   *
   * 用到它的皮肤 = 配色不可能在亮色下成立（深色海景、磷光终端）；
   * 不声明则跟随用户主题（浅色硬编码规则会按 `[data-theme="light"]` 生效）。
   */
  theme?: "dark" | "light";
  /**
   * 按配色变体覆盖整壳主题：一个皮肤里深浅混排时用（如 glass 的亮色玻璃）。
   *
   * 未登记的变体回落到 `theme`；两者都没声明则跟随用户主题。
   */
  themeByAccent?: Readonly<Record<string, "dark" | "light">>;
  /**
   * 整棵会话页实现。缺省表示沿用内置 `ChatView`。
   *
   * 提供后 `App.tsx` 不再挂载 `ChatView`，直接渲染本组件，因此它必须自己处理
   * 顶栏 / 侧栏 / 消息流 / Composer 四个区域（可以直接复用 `Conversation` /
   * `Composer`，它们已经吃全量 props）。
   */
  sessionView?: ComponentType<SessionViewProps>;
}

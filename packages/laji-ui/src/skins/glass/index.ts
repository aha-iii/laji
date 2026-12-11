import type { WorkbenchSkinPackage } from "../types";

/**
 * glass —— 玻璃态皮肤（深海鲸屿）。
 *
 * 与其他内置皮肤同构：作用域 `:root[data-workbench-skin="glass"]` 的一层样式，
 * 重定义 `--laji-*` / `--nd-*` 语义变量，再给侧栏 / 顶栏 / Composer / 浮层补
 * 玻璃面板与模糊。编译进渲染进程，不需要安装、也不落 userData。
 *
 * 十四套配色由 `data-skin-accent` 切换，各变体在 CSS 里自持色板，因此不共用
 * 变量驱动（各配色不是同一色相的旋转，见原型 samples/skin-prototypes/palettes.html）。
 * `abyss`（深海蓝）为默认，与布局无关的窗控条配色见 `main/window.ts`。
 *
 * 深浅混排：`paper` / `seaglass` / `dawn` / `moss` 四套是亮色玻璃，其余为深色。
 * 单值 `theme` 表达不了这种混排，所以同时声明 `themeByAccent`。
 */
export const glassSkin: WorkbenchSkinPackage = {
  id: "glass",
  accents: [
    "abyss",
    "graphite",
    "paper",
    "calm",
    "aurora",
    "celadon",
    "verdigris",
    "mint",
    "coral",
    "lilac",
    "polar",
    "seaglass",
    "dawn",
    "moss",
  ],
  stylesheet: "glass/glass.css",
  theme: "dark",
  themeByAccent: {
    paper: "light",
    seaglass: "light",
    dawn: "light",
    moss: "light",
  },
};

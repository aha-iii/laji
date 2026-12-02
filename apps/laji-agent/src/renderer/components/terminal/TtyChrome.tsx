// 终端皮肤专用壳层 chrome 图标（V3：细线方角）。
// 与 lucide 图标的差别：1.4px 描边、方角 linecap/miter join、无 rx 圆角、
// 纯 currentColor —— 和 tty 流 / 状态栏的线框语言一致。
// 只允许在 `workbenchSkin === "terminal"` 分支渲染，default 皮肤继续用现有图标。

interface TtyIconProps {
  /** 预留给需要镜像的图标（分栏线偏左/偏右）。 */
  side?: "left" | "right";
}

/** 顶栏分栏：直角方框 + 竖分隔线，按 side 镜像（窄栏在哪侧线就偏哪侧）。 */
export function TtyPaneIcon({ side = "left" }: TtyIconProps) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="square" strokeLinejoin="miter">
      <rect x="2" y="2.6" width="12" height="10.8" />
      <path d={side === "left" ? "M6 2.6v10.8" : "M10 2.6v10.8"} />
    </svg>
  );
}

/** 重命名标题：方角铅笔。 */
export function TtyPencilIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="square" strokeLinejoin="miter">
      <path d="M9.5 3.5l3 3L6 13l-3.5.5L3 10l6.5-6.5z" />
      <path d="M8.5 4.5l3 3" />
    </svg>
  );
}

/** 在外部编辑器打开：方框 + 右上箭头。 */
export function TtyExternalIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="square" strokeLinejoin="miter">
      <path d="M7 3.5H2.5v10h10V9" />
      <path d="M9.5 2.5h4v4" />
      <path d="M13.5 2.5l-6 6" />
    </svg>
  );
}

/**
 * 菜单栏品牌：折线 L 的单色版（L 形笔画 + 起点挖空球）。
 * 描边球心都走 currentColor——终端皮肤下由 CSS 上磷光色 + drop-shadow 发光。
 */
export function TtyMarkLogo() {
  return (
    <svg viewBox="0 0 512 512" width="17" height="17" aria-hidden="true">
      <rect width="512" height="512" rx="112" fill="var(--laji-tty-panel-2, #121712)" />
      <path
        d="M202 132V340H362"
        fill="none"
        stroke="currentColor"
        strokeWidth="62"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="202" cy="132" r="31" fill="var(--laji-tty-panel-2, #121712)" />
      <circle cx="202" cy="132" r="19" fill="currentColor" />
    </svg>
  );
}

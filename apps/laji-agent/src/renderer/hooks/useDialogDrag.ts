// 弹框标题的拖动：只移动弹框自己在窗口里的位置，不碰系统窗口。
//
// 不能用 `-webkit-app-region: drag` —— 那是 Chromium 的窗口拖动区，按住标题拖走的
// 是整个应用窗口。弹框是这个窗口里的一个卡片，所以用 pointer 事件平移 `.nd-dialog`。
//
// 平移用 `left/top` 而不是 `transform`：transform 会让弹框子树里按视口定位的浮层
// （Monaco 的 hover / suggest）改成按弹框定位，出现错位。

import { useCallback, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

/** 横向允许滑出窗口时，留在窗口里的最小宽度。 */
const KEEP_VISIBLE = 160;
/** 纵向至少留在窗口里的高度：盖住整条标题栏，否则弹框就抓不回来了。 */
const HEAD_KEEP_VISIBLE = 48;

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  /** offset 为 0 时弹框在视口里的位置，拖动范围的基准。 */
  baseLeft: number;
  baseTop: number;
  offsetX: number;
  offsetY: number;
  width: number;
  dialog: HTMLElement;
}

/** 弹框比视口还宽/高时没有合法区间，取区间中点（等价于原地不动）。 */
function clampAxis(v: number, min: number, max: number): number {
  if (min > max) return (min + max) / 2;
  return Math.min(Math.max(v, min), max);
}
export function useDialogDrag() {
  const offset = useRef({ x: 0, y: 0 });
  const drag = useRef<DragState | null>(null);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    // 标题里的按钮（差异跳转、关闭）自己吃掉按下事件，不当作拖动起点。
    if ((e.target as HTMLElement).closest("button, a, input, select, textarea")) return;
    const dialog = e.currentTarget.closest<HTMLElement>(".nd-dialog");
    if (!dialog) return;
    const rect = dialog.getBoundingClientRect();
    drag.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      baseLeft: rect.left - offset.current.x,
      baseTop: rect.top - offset.current.y,
      offsetX: offset.current.x,
      offsetY: offset.current.y,
      width: rect.width,
      dialog,
    };
    dialog.classList.add("nd-dialog-dragging");
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    // 弹框是 92vw×88vh，要求「整体留在窗口内」的话几乎没有行程（±几十 px），
    // 拖起来像不动。允许边缘滑出窗口，只保证标题栏仍在窗口里、可再次抓住。
    const x = clampAxis(
      d.offsetX + (e.clientX - d.startX),
      KEEP_VISIBLE - d.width - d.baseLeft,
      window.innerWidth - KEEP_VISIBLE - d.baseLeft,
    );
    const y = clampAxis(
      d.offsetY + (e.clientY - d.startY),
      -d.baseTop,
      window.innerHeight - HEAD_KEEP_VISIBLE - d.baseTop,
    );
    offset.current = { x, y };
    d.dialog.style.left = `${x}px`;
    d.dialog.style.top = `${y}px`;
  }, []);

  const endDrag = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    d.dialog.classList.remove("nd-dialog-dragging");
    if (e.currentTarget.hasPointerCapture(d.pointerId)) {
      e.currentTarget.releasePointerCapture(d.pointerId);
    }
  }, []);

  /** 双击标题回到居中位置。 */
  const onDoubleClick = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest("button, a")) return;
    const dialog = e.currentTarget.closest<HTMLElement>(".nd-dialog");
    if (!dialog) return;
    offset.current = { x: 0, y: 0 };
    dialog.style.left = "";
    dialog.style.top = "";
  }, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onDoubleClick,
  };
}

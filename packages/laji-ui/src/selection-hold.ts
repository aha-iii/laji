import { useSyncExternalStore } from "react";

/**
 * 时间线选字期间的「冻结」开关：读者按下鼠标到选区消失之间，正文不再重建、视口不再移动。
 *
 * 为什么必须冻结，而不是事后把选区补回来：
 *
 * - `MarkdownHtml` 每个流式批次都用 `dangerouslySetInnerHTML` 整块替换 `.md-chunk` 的子节点，
 *   选区端点所在的文本节点随之被换掉，浏览器当场把整个选区折叠掉。一场运行里每秒几十批，
 *   拖选走到一半锚点就没了，反选（向上拖）与 Ctrl+A 更是下一批 delta 就清空。
 * - 补回选区的做法只能覆盖「两端都在同一个 markdown 根里」的情形（`RichMarkdown` 里那套
 *   `locateText` 恢复），跨行选区（思考行 + 工具行 + 正文）依旧会塌到一个根上，而且拖拽
 *   中途的选区由浏览器持有，任何 `setBaseAndExtent` 都会打断用户正在进行的手势。
 * - 自动追底在拖选时每帧改写 `scrollTop`，鼠标下方的文字跟着走；`content-visibility: auto`
 *   跳过的行在 Chromium 里不可选，向上拖选会在视口顶部断掉。
 *
 * 所以这里只维护一个布尔：读者是否正在时间线上选字。文章冻结、追底让位、行跳过停用三者
 * 都读它，选完松手（或选区被清掉）后所有副作用一次性恢复。
 *
 * 选区只算「需要冻结」当它与正在流式的正文块相交（`.md-chunk-streaming`）：历史行不会被
 * 重建，选中它们不必把新内容也拦下来。
 */

/** 聊天时间线的两个可能根：桌面端是 `.nd-conversation-scroll`，其它宿主是 `.conversation`。 */
const TRANSCRIPT_SELECTOR = ".nd-conversation-scroll, .conversation";

/** 挂在 `<html>` 上，供 CSS 在被冻结期间关掉 `content-visibility` 跳过。 */
export const SELECTION_HOLD_CLASS = "as-selection-hold";

/** 每个 delta 都整块换 innerHTML 的正文块（`MarkdownHtml` 的尾块）。 */
const LIVE_CHUNK_SELECTOR = ".md-chunk-streaming";

let held = false;
/** 主键按下且起点在时间线内：拖选手势正在进行，此时选区可能还是折叠的。 */
let pressing = false;
let attached = false;
const listeners = new Set<() => void>();

function transcriptOf(node: Node | null): Element | null {
  // 不用 `instanceof Element`：宿主里元素/文本的全局构造器不总在作用域内，nodeType 更稳。
  const el = node && node.nodeType === 1 ? (node as Element) : (node?.parentElement ?? null);
  return el?.closest(TRANSCRIPT_SELECTOR) ?? null;
}

function selectionFreezesStream(): boolean {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  // 端点所在行可能已被移除（历史裁剪 / 换会话）：残留选区不能把正文冻住。
  if (!range.startContainer.isConnected && !range.endContainer.isConnected) return false;
  for (const el of document.querySelectorAll(LIVE_CHUNK_SELECTOR)) {
    try {
      if (range.intersectsNode(el)) return true;
    } catch {
      // 端点节点正在被替换：这一帧判不了，下一次 selectionchange 再说。
    }
  }
  return false;
}

function sync(): void {
  const next = pressing || selectionFreezesStream();
  if (next === held) return;
  held = next;
  document.documentElement.classList.toggle(SELECTION_HOLD_CLASS, next);
  for (const listener of [...listeners]) listener();
}

function onPointerDown(e: PointerEvent): void {
  // 只认主键：右键菜单与中键粘贴不该冻结正文。
  if (e.button !== 0) return;
  const next = transcriptOf(e.target as Node | null) !== null;
  if (next === pressing) return;
  pressing = next;
  sync();
}

function endPress(): void {
  if (!pressing) return;
  pressing = false;
  // 松手后选区若还在时间线里，冻结继续保持：此时再放流式更新进去，等于刚选好的字被清掉。
  sync();
}

function onSelectionChange(): void {
  // 拖选过程中选区一直在变，没有选区时「按下未松手」仍是冻结依据。
  sync();
}

function attach(): void {
  if (attached || typeof document === "undefined") return;
  attached = true;
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointerup", endPress, true);
  window.addEventListener("pointercancel", endPress, true);
  window.addEventListener("blur", endPress);
  document.addEventListener("selectionchange", onSelectionChange);
}

function detach(): void {
  if (!attached) return;
  attached = false;
  window.removeEventListener("pointerdown", onPointerDown, true);
  window.removeEventListener("pointerup", endPress, true);
  window.removeEventListener("pointercancel", endPress, true);
  window.removeEventListener("blur", endPress);
  document.removeEventListener("selectionchange", onSelectionChange);
  pressing = false;
  if (held) {
    held = false;
    document.documentElement.classList.remove(SELECTION_HOLD_CLASS);
  }
}

/** 命令式读取，给滚动钩子这类非 React 的帧回调使用。首次调用即开始跟踪。 */
export function isSelectionHeld(): boolean {
  attach();
  return held;
}

export function subscribeSelectionHold(listener: () => void): () => void {
  listeners.add(listener);
  // 订阅即开始跟踪：本模块没有 Provider，第一个消费者出现时挂监听就够了。
  attach();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) detach();
  };
}

/** 读者是否正在时间线上选字；变化会触发重渲染。 */
const noopSubscribe = () => () => {};

export function useSelectionHold(active = true): boolean {
  // 只有正在流式的正文需要跟着翻转：历史正文不会被重建，订阅它只是白花一次重渲染。
  // 注意两个 subscribe 必须是稳定引用，否则每次渲染都会重新订阅。
  return useSyncExternalStore(active ? subscribeSelectionHold : noopSubscribe, isSelectionHeld, () => false);
}

import { useSyncExternalStore } from "react";

import { TRANSCRIPT_SELECTOR, installSelectionRestore, transcriptOf } from "./selection-restore";

/**
 * 选区留在时间线时，自动滚动和行卸载要等选区清空。只有手势进行中或选区覆盖流式正文时，
 * 才暂停 Markdown 的 DOM 更新。这样选中历史消息也能继续看到新输出。
 *
 * 冻结只能盖住我们知道的重建路径；真把节点换掉时由 `selection-restore` 按下标放回去。
 */
export { TRANSCRIPT_SELECTOR };

export const SELECTION_HOLD_CLASS = "as-selection-hold";

let held = false;
let streamHeld = false;
let pressing = false;
let attached = false;
const listeners = new Set<() => void>();

/**
 * 正在追加的正文：`RichMarkdown` 用 `.md-streaming`，分块渲染（工具输出/思考）用
 * `.md-chunk-streaming`。两边都会整块重建自己的 DOM，都得拦住。
 */
const STREAM_SELECTOR = ".md-streaming, .md-chunk-streaming";

function currentRange(): Range | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  return range.startContainer.isConnected && range.endContainer.isConnected ? range : null;
}

function intersects(range: Range, selector: string): boolean {
  return Array.from(document.querySelectorAll(selector)).some((element) => range.intersectsNode(element));
}

export function syncSelectionHold(): void {
  const range = pressing ? null : currentRange();
  const next = pressing || (range !== null && (
    transcriptOf(range.startContainer) !== null ||
    transcriptOf(range.endContainer) !== null ||
    intersects(range, TRANSCRIPT_SELECTOR)
  ));
  const nextStream = pressing || (range !== null && intersects(range, STREAM_SELECTOR));
  if (next === held && nextStream === streamHeld) return;
  held = next;
  streamHeld = nextStream;
  document.documentElement.classList.toggle(SELECTION_HOLD_CLASS, held);
  for (const listener of [...listeners]) listener();
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  pressing = transcriptOf(event.target as Node | null) !== null;
  syncSelectionHold();
}

function endPress(): void {
  if (!pressing) return;
  pressing = false;
  syncSelectionHold();
}

function attach(): void {
  if (attached || typeof document === "undefined") return;
  attached = true;
  installSelectionRestore();
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointerup", endPress, true);
  window.addEventListener("pointercancel", endPress, true);
  window.addEventListener("blur", endPress);
  document.addEventListener("selectionchange", syncSelectionHold);
}

export function isSelectionHeld(): boolean {
  attach();
  return held;
}

export function isStreamingSelectionHeld(): boolean {
  attach();
  return streamHeld;
}

export function subscribeSelectionHold(listener: () => void): () => void {
  attach();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const noopSubscribe = () => () => {};
export function useStreamingSelectionHold(active: boolean): boolean {
  return useSyncExternalStore(active ? subscribeSelectionHold : noopSubscribe, isStreamingSelectionHeld, () => false);
}

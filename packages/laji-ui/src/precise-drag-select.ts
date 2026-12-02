/** Native text selection.

A caretRangeFromPoint override used to replace the engine selection. It
cleared the highlight on every move, so dragging upward flashed and collapsed
to a sliver. VS Code and other editors leave drag-select to the browser.
*/

export const PRECISE_DRAG_THRESHOLD_PX = 3;

const IGNORE_SELECTOR = [
  "textarea",
  "input",
  "select",
  "button",
  "a",
  "[contenteditable='true']",
  "[contenteditable='']",
  ".monaco-editor",
  ".composer-box",
  ".nd-app-chrome",
  ".nd-topbar",
  ".nd-menubar",
  ".nd-panel-resizer",
  "[data-no-drag-select]",
].join(",");

export function isDragPastThreshold(
  startX: number,
  startY: number,
  x: number,
  y: number,
  thresholdPx = PRECISE_DRAG_THRESHOLD_PX,
): boolean {
  const dx = x - startX;
  const dy = y - startY;
  return dx * dx + dy * dy >= thresholdPx * thresholdPx;
}

export function shouldIgnoreDragSelectTarget(target: EventTarget | null): boolean {
  if (target instanceof Text && target.parentElement) {
    return shouldIgnoreDragSelectTarget(target.parentElement);
  }
  if (!(target instanceof Element)) return true;
  return target.closest(IGNORE_SELECTOR) != null;
}

export function applyOrderedSelection(anchor: Range, end: Range): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  try {
    const backwards = anchor.compareBoundaryPoints(Range.START_TO_START, end) > 0;
    if (backwards) {
      range.setStart(end.startContainer, end.startOffset);
      range.setEnd(anchor.startContainer, anchor.startOffset);
    } else {
      range.setStart(anchor.startContainer, anchor.startOffset);
      range.setEnd(end.startContainer, end.startOffset);
    }
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    /* detached node during stream re-render */
  }
}

export function installPreciseDragSelect(_root: Document | HTMLElement = document): () => void {
  return () => {};
}

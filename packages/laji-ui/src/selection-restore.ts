/**
 * 时间线选区的「放回去」机制。
 *
 * 冻结（`selection-hold`）只能挡住我们已知的重建路径；一次运行里还有若干条会整块换掉
 * 正文节点、我们管不到的路径（历史行落位、chunk 重排、链接体检改标、字体度量回流触发的
 * 占位切换……）。只要节点被换，浏览器就把选区折叠掉，表现出来就是「拖选走到一半蓝底没了」
 * 「Ctrl+A 闪一下就没」。
 *
 * 所以这里记的是**相对时间线根节点的字符偏移**：选区两端各落在第几个字符，重置时按同一
 * 偏移遍历回当前 DOM。选区上方的内容在运行期间不会变长，偏移因此是稳定的；恢复前后比对
 * 选中文本，内容真变了就放弃，避免把选区挪到别的句子上。
 */

export const TRANSCRIPT_SELECTOR = ".nd-conversation-scroll, .conversation, .run-detail-modal-body";

interface SavedSelection {
  root: HTMLElement;
  start: number;
  end: number;
  backward: boolean;
  text: string;
}

let saved: SavedSelection | null = null;
let root: HTMLElement | null = null;
let observer: MutationObserver | null = null;
let frame = 0;
let attached = false;

export function transcriptOf(node: Node | null): Element | null {
  const element = node?.nodeType === 1 ? (node as Element) : node?.parentElement;
  return element?.closest(TRANSCRIPT_SELECTOR) ?? null;
}

function rootOf(node: Node | null): HTMLElement | null {
  const found = transcriptOf(node);
  // 鸭子类型而不是 `instanceof HTMLElement`：测试与宿主环境未必装着 DOM 全局构造器。
  if (!found || found.nodeType !== 1 || typeof found.closest !== "function") return null;
  const at = found as HTMLElement;
  // 时间线的根是滚动区本身；`.conversation` 只是它里面的内容层。
  return at.closest<HTMLElement>(".nd-conversation-scroll") ?? at;
}

/** 端点在本根节点全部文本里的字符偏移；端点不在文本节点内时返回 -1。 */
function offsetOf(at: HTMLElement, node: Node, offset: number): number {
  if (node.nodeType !== 3) return -1;
  if (typeof at.contains !== "function" || !at.contains(node)) return -1;
  if (typeof document.createRange !== "function") return -1;
  const probe = document.createRange();
  try {
    probe.selectNodeContents(at);
    probe.setEnd(node, offset);
  } catch {
    return -1;
  }
  return probe.toString().length;
}

/** 把字符偏移落回当前 DOM：遍历文本节点累计长度，越界返回 null。 */
function locate(at: HTMLElement, charOffset: number): { node: Text; offset: number } | null {
  if (typeof document.createTreeWalker !== "function") return null;
  const walker = document.createTreeWalker(at, NodeFilter.SHOW_TEXT);
  let remaining = charOffset;
  for (let node = walker.nextNode(); node && node.nodeType === 3; node = walker.nextNode()) {
    const text = node as Text;
    const length = text.data.length;
    if (remaining <= length) return { node: text, offset: remaining };
    remaining -= length;
  }
  return null;
}

function currentRange(): Range | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  return range.startContainer.isConnected && range.endContainer.isConnected ? range : null;
}

/**
 * 选区还在时间线里就记住它；交给浏览器自己管的选区不做任何干预。
 *
 * 选区被折叠时**不**清快照：节点被替换掉的同一批提交也会先发一次「折叠」的
 * selectionchange，抢在观察器前面把快照删掉，就等于什么都没记住。真正的「读者不要这段
 * 选区了」由下一次 pointerdown / Esc 表达。
 */
function remember(): void {
  const range = currentRange();
  if (!range) return;
  const at = rootOf(range.startContainer) ?? rootOf(range.endContainer);
  if (!at) {
    saved = null;
    return;
  }
  const start = offsetOf(at, range.startContainer, range.startOffset);
  const end = offsetOf(at, range.endContainer, range.endOffset);
  if (start < 0 || end < 0) {
    saved = null;
    return;
  }
  saved = { root: at, start, end, backward: start > end, text: range.toString() };
  if (at !== root) {
    root = at;
    watch(at);
  }
}

function applyRestore(): void {
  frame = 0;
  const snapshot = saved;
  if (!snapshot || !snapshot.root.isConnected) return;
  // 选区还在（非折叠、端点没被换掉）说明浏览器自己管得住，不去抢。
  if (currentRange()) return;
  const first = locate(snapshot.root, Math.min(snapshot.start, snapshot.end));
  const last = locate(snapshot.root, Math.max(snapshot.start, snapshot.end));
  if (!first || !last) return;
  const restored = document.createRange();
  try {
    restored.setStart(first.node, first.offset);
    restored.setEnd(last.node, last.offset);
  } catch {
    return;
  }
  if (snapshot.text !== "" && restored.toString() !== snapshot.text) return;
  window.getSelection()?.setBaseAndExtent(
    restored.startContainer,
    restored.startOffset,
    restored.endContainer,
    restored.endOffset,
  );
}

function scheduleRestore(): void {
  if (frame !== 0 || saved === null || typeof requestAnimationFrame !== "function") return;
  frame = requestAnimationFrame(applyRestore);
}

function watch(target: HTMLElement): void {
  observer?.disconnect();
  observer = null;
  if (typeof MutationObserver === "undefined") return;
  observer = new MutationObserver(() => {
    // 节点被换掉的那一批提交：等这一帧画完再按偏移落回去。
    if (!currentRange()) scheduleRestore();
  });
  observer.observe(target, { childList: true, subtree: true, characterData: true });
}

function clearSaved(): void {
  if (frame !== 0) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  saved = null;
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  // 每一次按下都是读者重新表达意图：旧快照从这一刻作废，不再往新选区上搬。
  clearSaved();
  const next = rootOf(event.target as Node | null);
  if (next !== root) {
    root = next;
    observer?.disconnect();
    observer = null;
    if (next) watch(next);
  }
}

export function installSelectionRestore(): void {
  if (attached || typeof document === "undefined") return;
  attached = true;
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") clearSaved();
  }, true);
  document.addEventListener("selectionchange", remember);
  window.addEventListener("blur", clearSaved);
}

/** 测试与宿主清理用。 */
export function resetSelectionRestore(): void {
  observer?.disconnect();
  observer = null;
  if (frame !== 0) cancelAnimationFrame(frame);
  frame = 0;
  saved = null;
  root = null;
  attached = false;
}

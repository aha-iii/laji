// Ctrl/Cmd+A selects the focused field or the text block under the caret.
// The Edit menu must not call webContents.selectAll(), which selects the whole window.

import { syncSelectionHold } from "@laji/ui/selection-hold";

const LOCAL_BLOCK = [
  "pre",
  ".rc-code-body",
  ".rc-code",
  ".code-block",
  ".user-msg-body",
  ".user-msg",
  ".assistant-answer",
  ".markdown-body",
  ".md-chunk",
  ".activity-stream-thought-body",
  ".shell-run-output",
  ".shell-cmd",
  ".diff-body",
  ".file-diff-code",
  ".reasoning-body",
  ".explore-step-mcp-code",
  ".web-harness-output",
  ".event-json",
  ".compaction-modal-pre",
  ".harness-stream-row",
].join(",");

const NON_TEXT_INPUT = new Set([
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "file",
  "color",
  "range",
  "image",
  "hidden",
]);

function isTextField(el: HTMLElement): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return !el.disabled;
  if (!(el instanceof HTMLInputElement) || el.disabled) return false;
  return !NON_TEXT_INPUT.has(el.type);
}

/** Monaco and xterm own Ctrl+A; do not replace their selection. */
function isEditorHost(el: HTMLElement): boolean {
  return el.closest(".monaco-editor, .xterm") !== null;
}

function selectEditable(el: HTMLElement): boolean {
  if (isTextField(el)) {
    el.select();
    return true;
  }
  if (el.isContentEditable) {
    selectNodeContents(el);
    return true;
  }
  return false;
}

function selectNodeContents(el: Element): void {
  const doc = el.ownerDocument;
  const range = doc.createRange();
  range.selectNodeContents(el);
  const sel = doc.getSelection();
  if (!sel) return;
  sel.removeAllRanges();
  sel.addRange(range);
  syncSelectionHold();
}

function elementFromSelection(doc: Document): Element | null {
  const sel = doc.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const node = sel.anchorNode;
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

/** Prefer the code/text body inside a card so the header and buttons stay out. */
function resolveBlock(origin: Element): Element | null {
  const block = origin.closest(LOCAL_BLOCK);
  if (!block) return null;
  if (block.matches(".rc-code, .code-block") && !origin.closest("pre")) {
    return block.querySelector("pre") ?? block;
  }
  if (block.matches(".user-msg") && !origin.closest(".user-msg-body")) {
    return block.querySelector(".user-msg-body") ?? block;
  }
  return block;
}

/**
 * Select the focused field or the text block under the caret.
 *
 * Returns true only when this function actually changed the selection. Callers
 * must fall back to the browser's native select-all when it returns false —
 * swallowing the chord without selecting anything is what broke Ctrl+A in the
 * desktop console (no caret in a whitelisted block, click on empty space, …).
 */
export function selectAllScoped(doc: Document = document): boolean {
  const active = doc.activeElement;
  if (active instanceof HTMLElement && isEditorHost(active)) return false;
  if (active instanceof HTMLElement && selectEditable(active)) return true;

  const origin = elementFromSelection(doc);
  if (!origin || origin === doc.body || origin === doc.documentElement) return false;
  const editable = origin.closest("textarea, input, [contenteditable='true'], [contenteditable='plaintext-only']");
  if (editable instanceof HTMLElement && !isEditorHost(editable) && selectEditable(editable)) return true;
  const block = resolveBlock(origin);
  if (!block) return false;
  selectNodeContents(block);
  return true;
}

function isSelectAllChord(e: KeyboardEvent): boolean {
  if (e.shiftKey || e.altKey || e.isComposing) return false;
  if (!(e.ctrlKey || e.metaKey)) return false;
  return e.key === "a" || e.key === "A";
}

export function installScopedSelectAll(): void {
  const g = globalThis as { __lajiSelectAllScoped?: () => boolean };
  g.__lajiSelectAllScoped = () => selectAllScoped(document);
  // Capture phase: the desktop shell owns Ctrl/Cmd+A only when it can resolve a
  // scoped text block. Otherwise we leave the event alone so the browser runs
  // its native select-all on the focused field / whole view.
  window.addEventListener(
    "keydown",
    (e) => {
      if (!isSelectAllChord(e)) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        (isTextField(active) || active.isContentEditable || isEditorHost(active))
      ) {
        return;
      }
      if (selectAllScoped(document)) e.preventDefault();
    },
    true,
  );
}

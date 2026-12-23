import { useSyncExternalStore } from "react";

export interface FileComment {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  snippet: string;
  comment: string;
  createdAt: number;
}

const EMPTY_COMMENTS: readonly FileComment[] = [];
let activeScope = "__default__";
const commentsByScope = new Map<string, readonly FileComment[]>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function setFileCommentsScope(scope: string): void {
  const next = scope || "__default__";
  if (activeScope === next) return;
  activeScope = next;
  emit();
}

export function getFileComments(): readonly FileComment[] {
  return commentsByScope.get(activeScope) ?? EMPTY_COMMENTS;
}

export function addFileComment(input: Omit<FileComment, "id" | "createdAt">): FileComment {
  const item: FileComment = {
    ...input,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
  };
  const current = getFileComments();
  commentsByScope.set(activeScope, [...current, item]);
  emit();
  return item;
}

export function removeFileComment(id: string): void {
  const current = getFileComments();
  const next = current.filter((c) => c.id !== id);
  if (next.length === current.length) return;
  if (next.length === 0) commentsByScope.delete(activeScope);
  else commentsByScope.set(activeScope, next);
  emit();
}

export function updateFileComment(id: string, comment: string): void {
  const trimmed = comment.trim();
  if (!trimmed) return;
  const current = getFileComments();
  let changed = false;
  const next = current.map((c) => {
    if (c.id !== id || c.comment === trimmed) return c;
    changed = true;
    return { ...c, comment: trimmed };
  });
  if (changed) {
    commentsByScope.set(activeScope, next);
    emit();
  }
}

export function clearFileComments(): void {
  if (!commentsByScope.has(activeScope)) return;
  commentsByScope.delete(activeScope);
  emit();
}

export function useFileComments(): readonly FileComment[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getFileComments,
    getFileComments,
  );
}

export function formatLineRange(startLine: number, endLine: number): string {
  if (startLine <= 0) return "片段";
  return startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`;
}

/** 批注条目里那行源码片段：压成单行，过长截断。 */
export function formatCommentSnippet(snippet: string): string {
  const oneLine = snippet.trim().replace(/\s+/g, " ");
  return oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine;
}

/** `formatLineRange` 的逆操作：`L17-18` / `L17` → 行号；`片段` 或无法解析时返回空对象。 */
export function parseLineRangeLabel(range: string): { startLine?: number; endLine?: number } {
  const m = /^L(\d+)(?:-(\d+))?$/.exec(range.trim());
  if (!m) return {};
  const startLine = Number(m[1]);
  return { startLine, endLine: m[2] ? Number(m[2]) : startLine };
}

export function formatFileCommentsPrompt(items: readonly FileComment[]): string {
  if (items.length === 0) return "";
  const blocks: string[] = [];
  for (const c of items) {
    const range = formatLineRange(c.startLine, c.endLine);
    const quote = c.snippet
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(" ");
    const shortQuote = quote.length > 100 ? `${quote.slice(0, 100)}…` : quote;
    const head = `[批注 ${c.path} ${range}] ${c.comment}`;
    blocks.push(shortQuote ? `${head}\n引用：${shortQuote}` : head);
  }
  return blocks.join("\n\n");
}

export interface ParsedPromptComment {
  path: string;
  range: string;
  comment: string;
  quote?: string;
}

export function extractFileCommentsFromPrompt(text: string): {
  body: string;
  comments: ParsedPromptComment[];
} {
  const blockRe = /(?:^|\n\n)\[批注 ([^\s\]]+) (L\d+(?:-\d+)?|片段)\] ([^\n]+)(?:\n引用：([^\n]+))?/g;
  const comments: ParsedPromptComment[] = [];
  const body = text
    .replace(blockRe, (_m, path: string, range: string, comment: string, quote?: string) => {
      comments.push({ path, range, comment, quote });
      return "";
    })
    .trim();
  return { body, comments };
}

import { useSyncExternalStore } from "react";

export interface QuoteItem {
  id: string;
  text: string;
}

const EMPTY_QUOTES: readonly QuoteItem[] = [];
let activeScope = "__default__";
const quotesByScope = new Map<string, readonly QuoteItem[]>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function setQuoteScope(scope: string): void {
  const next = scope || "__default__";
  if (activeScope === next) return;
  activeScope = next;
  emit();
}

export function getQuotes(): readonly QuoteItem[] {
  return quotesByScope.get(activeScope) ?? EMPTY_QUOTES;
}

export function addQuote(text: string): void {
  const clean = text.trim();
  if (!clean) return;
  const item: QuoteItem = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    text: clean.length > 1500 ? `${clean.slice(0, 1500)}…` : clean,
  };
  quotesByScope.set(activeScope, [...getQuotes(), item]);
  emit();
}

export function removeQuote(id: string): void {
  const current = getQuotes();
  const next = current.filter((q) => q.id !== id);
  if (next.length === current.length) return;
  if (next.length === 0) quotesByScope.delete(activeScope);
  else quotesByScope.set(activeScope, next);
  emit();
}

export function clearQuotes(): void {
  if (!quotesByScope.has(activeScope)) return;
  quotesByScope.delete(activeScope);
  emit();
}

export function useQuotes(): readonly QuoteItem[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getQuotes,
    getQuotes,
  );
}

export function formatQuotesPrompt(items: readonly QuoteItem[]): string {
  if (items.length === 0) return "";
  // 每条引用各自成一个 blockquote 块（空行分隔）：合到一根竖线里就再也拆不回单条，
  // 已发送消息里也就没法按条收进 Quote 气泡。
  return items
    .map((q) => `> ${q.text.replace(/\r?\n/g, "\n> ")}`)
    .join("\n\n");
}

/**
 * 从已发送的 prompt 里剥出划词引用，交给消息气泡按条展示。
 *
 * 只认「整块每一行都以 `>` 开头」的块：正文里用户手写的引用符号不动，避免误吞。
 * 块内单独一行 `>` 是旧版分条格式（`\n>\n`），这里一并拆开。
 */
export function extractQuotesFromPrompt(text: string): { body: string; quotes: string[] } {
  if (!text.includes(">")) return { body: text, quotes: [] };
  const quotes: string[] = [];
  const kept: string[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split(/\r?\n/);
    const filled = lines.filter((l) => l.trim() !== "");
    if (filled.length === 0) continue;
    if (!filled.every((l) => /^\s*>/.test(l))) {
      kept.push(block);
      continue;
    }
    let current: string[] = [];
    const flush = () => {
      const joined = current.join("\n").trim();
      if (joined) quotes.push(joined);
      current = [];
    };
    for (const line of lines) {
      const content = /^\s*>\s?(.*)$/.exec(line)?.[1] ?? "";
      if (content.trim() === "") flush();
      else current.push(content);
    }
    flush();
  }
  return { body: kept.join("\n\n").trim(), quotes };
}

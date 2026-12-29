import { useSyncExternalStore } from "react";
import { requestRunLocate } from "./run-locate-bus";

export interface QuoteItem {
  id: string;
  text: string;
  /** 可选的追问/批注内容。 */
  comment?: string;
  /** 来源轮次 ID，用于点击引用时精准定位回原消息。 */
  runId?: string;
}

export interface ParsedQuote {
  text: string;
  comment?: string;
}

export interface AddQuoteOptions {
  comment?: string;
  runId?: string;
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

export function addQuote(text: string, opts?: AddQuoteOptions): QuoteItem | null {
  const clean = text.trim();
  if (!clean) return null;
  const comment = opts?.comment?.trim();
  const item: QuoteItem = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    text: clean.length > 1500 ? `${clean.slice(0, 1500)}…` : clean,
    ...(comment ? { comment } : {}),
    ...(opts?.runId ? { runId: opts.runId } : {}),
  };
  quotesByScope.set(activeScope, [...getQuotes(), item]);
  emit();
  return item;
}

export function updateQuoteComment(id: string, comment: string): void {
  const current = getQuotes();
  let changed = false;
  const next = current.map((q) => {
    if (q.id !== id) return q;
    const normalized = comment.length === 0 ? undefined : comment;
    if (q.comment === normalized) return q;
    changed = true;
    if (normalized === undefined) {
      const rest = { ...q };
      delete rest.comment;
      return rest;
    }
    return { ...q, comment: normalized };
  });
  if (!changed) return;
  quotesByScope.set(activeScope, next);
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
    .map((q) => {
      const quoted = `> ${q.text.replace(/\r?\n/g, "\n> ")}`;
      const comment = q.comment?.trim();
      return comment ? `${quoted}\n追问：${comment}` : quoted;
    })
    .join("\n\n");
}

const QUOTE_COMMENT_PREFIX = /^追问[：:]\s*(.*)$/;

/**
 * 从已发送的 prompt 里剥出划词引用（含可选的 `追问：` 行），交给消息气泡按条展示。
 *
 * 只认「整块每一行都以 `>` 开头（以及紧随其后的 `追问：` 追问内容）」的块：
 * 正文里用户手写的普通内容不动，避免误吞。
 * 块内单独一行 `>` 是旧版分条格式（`\n>\n`），这里一并拆开。
 */
export function extractQuoteItemsFromPrompt(text: string): { body: string; quotes: ParsedQuote[] } {
  if (!text.includes(">")) return { body: text, quotes: [] };
  const quotes: ParsedQuote[] = [];
  const kept: string[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split(/\r?\n/);
    const filled = lines.filter((l) => l.trim() !== "");
    if (filled.length === 0) continue;
    if (!/^\s*>/.test(filled[0] ?? "")) {
      kept.push(block);
      continue;
    }
    const blockQuotes: ParsedQuote[] = [];
    let currentQuote: string[] = [];
    let currentComment: string[] | null = null;
    let valid = true;

    const flush = () => {
      const joined = currentQuote.join("\n").trim();
      const comment = currentComment ? currentComment.join("\n").trim() : "";
      if (joined) {
        blockQuotes.push(comment ? { text: joined, comment } : { text: joined });
      }
      currentQuote = [];
      currentComment = null;
    };

    for (const line of lines) {
      if (line.trim() === "") continue;
      const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
      if (quoteMatch) {
        if (currentComment !== null) flush();
        const content = quoteMatch[1] ?? "";
        if (content.trim() === "") flush();
        else currentQuote.push(content);
        continue;
      }
      const commentMatch = QUOTE_COMMENT_PREFIX.exec(line);
      if (commentMatch && currentQuote.length > 0 && currentComment === null) {
        currentComment = [commentMatch[1] ?? ""];
        continue;
      }
      if (currentComment !== null) {
        currentComment.push(line);
        continue;
      }
      valid = false;
      break;
    }

    if (!valid) {
      kept.push(block);
      continue;
    }
    flush();
    quotes.push(...blockQuotes);
  }
  return { body: kept.join("\n\n").trim(), quotes };
}

/**
 * 兼容旧调用方：仅返回引用正文字符串数组。
 */
export function extractQuotesFromPrompt(text: string): { body: string; quotes: string[] } {
  const res = extractQuoteItemsFromPrompt(text);
  return { body: res.body, quotes: res.quotes.map((q) => q.text) };
}

function normalizeForMatch(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

interface TextPos {
  node: Text;
  offset: number;
}

const SKIP_LOCATE_SELECTOR = ".composer-comments-popover, .user-msg-context, .nd-quote-popover, script, style";

/**
 * 在指定轮次 DOM 内按规范化空白匹配引用文本，返回精确的 DOM Range（可跨 inline 标签如 `code`/`strong`）。
 */
export function findTextRangeInElement(root: HTMLElement, query: string): Range | null {
  const full = normalizeForMatch(query);
  if (!full) return null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_LOCATE_SELECTOR)) return NodeFilter.FILTER_REJECT;
      if (!node.nodeValue) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let normalized = "";
  const positions: TextPos[] = [];
  let prevSpace = true;

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const value = textNode.nodeValue ?? "";
    for (let i = 0; i < value.length; i++) {
      const ch = value.charAt(i);
      if (/\s/.test(ch)) {
        if (!prevSpace) {
          normalized += " ";
          positions.push({ node: textNode, offset: i });
          prevSpace = true;
        }
      } else {
        normalized += ch;
        positions.push({ node: textNode, offset: i });
        prevSpace = false;
      }
    }
    current = walker.nextNode();
  }

  const trimmedLen = normalized.endsWith(" ") ? normalized.length - 1 : normalized.length;
  const hay = trimmedLen === normalized.length ? normalized : normalized.slice(0, trimmedLen);
  if (!hay) return null;

  const probes = [full];
  if (full.length > 80) probes.push(full.slice(0, 80));
  if (full.length > 36) probes.push(full.slice(0, 36));

  for (const probe of probes) {
    if (probe.length < 2) continue;
    const idx = hay.indexOf(probe);
    if (idx === -1) continue;
    const endIdx = idx + probe.length - 1;
    const start = positions[idx];
    const end = positions[endIdx];
    if (!start || !end) continue;
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, Math.min(end.offset + 1, end.node.nodeValue?.length ?? end.offset + 1));
    return range;
  }
  return null;
}

let clearHighlightTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
let lastHighlightedEl: HTMLElement | null = null;

function highlightAndScrollToRange(runEl: HTMLElement, range: Range): void {
  if (clearHighlightTimer !== null) {
    globalThis.clearTimeout(clearHighlightTimer);
    clearHighlightTimer = null;
  }
  if (lastHighlightedEl) {
    lastHighlightedEl.classList.remove("nd-quote-line-located");
    lastHighlightedEl = null;
  }

  // 优先用 CSS Custom Highlight API 精准高亮匹配文本（不修改 DOM，跨 inline 标签也生效）。
  const cssAny = globalThis.CSS as unknown as {
    highlights?: { set(name: string, h: unknown): void; delete(name: string): void };
  };
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (cssAny?.highlights && HighlightCtor) {
    try {
      cssAny.highlights.set("laji-quote-locate", new HighlightCtor(range));
    } catch {
      // ignore unsupported highlight errors
    }
  }

  const startEl =
    range.startContainer instanceof HTMLElement ? range.startContainer : range.startContainer.parentElement;
  const blockEl =
    startEl?.closest<HTMLElement>("p, li, pre, blockquote, tr, td, th, h1, h2, h3, h4, h5, h6, .user-msg-body") ??
    startEl;
  if (blockEl && runEl.contains(blockEl)) {
    blockEl.classList.add("nd-quote-line-located");
    lastHighlightedEl = blockEl;
  }

  const rect = range.getBoundingClientRect();
  const scroller = runEl.closest<HTMLElement>(".nd-conversation-scroll");
  if (scroller && rect.height > 0) {
    const scrollerRect = scroller.getBoundingClientRect();
    const targetTop =
      scroller.scrollTop + (rect.top - scrollerRect.top) - scrollerRect.height / 2 + rect.height / 2;
    scroller.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  } else if (blockEl) {
    blockEl.scrollIntoView({ behavior: "smooth", block: "center" });
  } else {
    runEl.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  clearHighlightTimer = globalThis.setTimeout(() => {
    cssAny?.highlights?.delete("laji-quote-locate");
    if (lastHighlightedEl) {
      lastHighlightedEl.classList.remove("nd-quote-line-located");
      lastHighlightedEl = null;
    }
    clearHighlightTimer = null;
  }, 2200);
}

/**
 * 在当前已挂载的会话 DOM 中查找某条引用对应的精确 Range（供高亮与气泡定位复用）。
 */
export function findQuoteRangeInConversation(
  text: string,
  preferredRunId?: string,
  excludeRunId?: string,
): Range | null {
  if (typeof document === "undefined") return null;
  const full = normalizeForMatch(text);
  if (!full) return null;

  if (preferredRunId && preferredRunId !== excludeRunId) {
    const runEl = document.querySelector<HTMLElement>(`.conversation [data-run-id="${CSS.escape(preferredRunId)}"]`);
    if (runEl) {
      const range = findTextRangeInElement(runEl, full);
      if (range) return range;
    }
  }

  const probe = full.length > 80 ? full.slice(0, 80) : full;
  const nodes = Array.from(document.querySelectorAll<HTMLElement>(".conversation [data-run-id]"));
  for (const el of nodes) {
    const runId = el.getAttribute("data-run-id");
    if (!runId || runId === excludeRunId) continue;
    const range = findTextRangeInElement(el, probe);
    if (range) return range;
  }
  return null;
}

/**
 * 点击引用内容后定位回会话里文本所在的精确行并高亮。
 *
 * 先走 `requestRunLocate(runId)` 解除贴底跟随（若该轮尚未挂载也会触发宿主按需加载），
 * 随后在目标轮次 DOM 内用 `TreeWalker` 找到引用文本的精确 `Range`，把该行滚动到视口中央并高亮。
 */
export function locateQuoteInConversation(
  text: string,
  preferredRunId?: string,
  excludeRunId?: string,
): boolean {
  if (typeof document === "undefined") return false;
  const full = normalizeForMatch(text);
  if (!full) return false;

  const tryScrollInRun = (runId: string): boolean => {
    const runEl = document.querySelector<HTMLElement>(`.conversation [data-run-id="${CSS.escape(runId)}"]`);
    if (!runEl) return false;
    const range = findTextRangeInElement(runEl, full);
    if (!range) return false;
    // 先通知滚动 hook 解除贴底跟随，再把精确行滚到视口中央。
    requestRunLocate(runId);
    highlightAndScrollToRange(runEl, range);
    return true;
  };

  if (preferredRunId && preferredRunId !== excludeRunId) {
    if (tryScrollInRun(preferredRunId)) return true;
    // 轮次可能尚未挂载（懒加载历史），先触发宿主定位再重试几次。
    if (requestRunLocate(preferredRunId)) {
      let tries = 0;
      const timer = globalThis.setInterval(() => {
        tries += 1;
        if (tryScrollInRun(preferredRunId) || tries >= 15) {
          globalThis.clearInterval(timer);
        }
      }, 100);
      return true;
    }
  }

  const probe = full.length > 80 ? full.slice(0, 80) : full;
  const probeShort = full.length > 36 ? full.slice(0, 36) : full;
  const nodes = Array.from(document.querySelectorAll<HTMLElement>(".conversation [data-run-id]"));
  let fallbackRunId: string | null = null;
  let fallbackEl: HTMLElement | null = null;

  for (const el of nodes) {
    const runId = el.getAttribute("data-run-id");
    if (!runId || runId === excludeRunId) continue;
    const range = findTextRangeInElement(el, probe);
    if (range) {
      requestRunLocate(runId);
      highlightAndScrollToRange(el, range);
      return true;
    }
    if (!fallbackEl && probeShort.length >= 6 && findTextRangeInElement(el, probeShort)) {
      fallbackEl = el;
      fallbackRunId = runId;
    }
  }

  if (fallbackEl && fallbackRunId) {
    const range = findTextRangeInElement(fallbackEl, probeShort);
    requestRunLocate(fallbackRunId);
    if (range) {
      highlightAndScrollToRange(fallbackEl, range);
    } else {
      fallbackEl.scrollIntoView({ behavior: "smooth", block: "center" });
      fallbackEl.classList.add("nd-run-located");
      globalThis.setTimeout(() => fallbackEl.classList.remove("nd-run-located"), 1700);
    }
    return true;
  }
  return false;
}

// 划词弹窗直接点「↑ 发送」时的宿主发送总线（挂在 window 单例上，和 `run-locate-bus` 同构）。
export type QuoteSendHandler = (item: QuoteItem) => boolean | Promise<boolean>;

interface QuoteSendBus {
  handler: QuoteSendHandler | null;
}

function quoteSendBus(): QuoteSendBus {
  const w = window as unknown as { __lajiQuoteSendBus?: QuoteSendBus };
  w.__lajiQuoteSendBus ??= { handler: null };
  return w.__lajiQuoteSendBus;
}

export function registerQuoteSendHandler(handler: QuoteSendHandler | null): () => void {
  if (typeof window === "undefined") return () => {};
  quoteSendBus().handler = handler;
  return () => {
    if (quoteSendBus().handler !== handler) return;
    quoteSendBus().handler = null;
  };
}

export function hasQuoteSendHandler(): boolean {
  if (typeof window === "undefined") return false;
  return quoteSendBus().handler !== null;
}

export function requestQuoteSend(item: QuoteItem): boolean | Promise<boolean> {
  if (typeof window === "undefined") return false;
  return quoteSendBus().handler?.(item) ?? false;
}

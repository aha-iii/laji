// Browser-style in-page find bar (Ctrl+F) — pure renderer implementation.
//
// Highlights are drawn with the CSS Custom Highlight API over the rendered DOM
// (no DOM mutation). We deliberately do NOT use `webContents.findInPage`: it
// steals DOM focus / kills IME composition on every call (long-standing
// Electron behavior) and the focus cannot be reliably won back — the bar kept
// losing the caret after every search. Nothing in this implementation ever
// blurs or re-focuses anything, so the caret stays in the input by construction.

import { useEffect, useRef, useState } from "react";

import { useT } from "../i18n";

const FIND_HL = "laji-find";
const ACTIVE_HL = "laji-find-active";
/** Pathological-documents guard: highlight registry cost grows with matches. */
const MAX_MATCHES = 1000;

type HighlightObj = { add(range: Range): unknown };

/** CSS Custom Highlight API shim — not in the TS DOM lib yet.
 *  注意：`Highlight` 构造函数是 window 上的全局类（`new Highlight(...)`），不在
 *  `CSS` 下；注册表才是 `CSS.highlights`。之前写成 `CSS.Highlight` 导致 shim 永远
 *  判定 API 不存在，搜索被静默禁用（症状：永远显示无结果）。 */
function highlightSupport(): { registry: Map<string, unknown>; Highlight: new (...ranges: Range[]) => HighlightObj } | null {
  const w = window as unknown as { Highlight?: new (...ranges: Range[]) => HighlightObj };
  const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  if (!registry || !w.Highlight) return null;
  return { registry, Highlight: w.Highlight };
}

/** Case-insensitive matches of `query` as Ranges over text nodes under `root`. */
function collectRanges(root: Element, query: string, cap: number): Range[] {
  const q = query.toLowerCase();
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = (node as Text).parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEXTAREA") return NodeFilter.FILTER_REJECT;
      if (parent.closest(".nd-findbar")) return NodeFilter.FILTER_REJECT;
      const value = (node as Text).nodeValue;
      return value && value.toLowerCase().includes(q) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  let node = walker.nextNode() as Text | null;
  while (node && ranges.length < cap) {
    const text = node.nodeValue ?? "";
    const lower = text.toLowerCase();
    let idx = lower.indexOf(q);
    while (idx >= 0 && ranges.length < cap) {
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + q.length);
      ranges.push(range);
      idx = lower.indexOf(q, idx + q.length);
    }
    node = walker.nextNode() as Text | null;
  }
  return ranges;
}

export function FindBar({ onClose }: { onClose(): void }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [total, setTotal] = useState(0);
  const [active, setActive] = useState(0); // 0-based index into rangesRef
  const inputRef = useRef<HTMLInputElement>(null);
  const rangesRef = useRef<Range[]>([]);
  /** IME 组词中：true 期间不刷新搜索（计数会跟着拼音乱跳）。 */
  const composingRef = useRef(false);
  /** 组词结束强制重搜：compositionend 时 query 往往没变，effect 不会自己重跑。 */
  const [searchNonce, setSearchNonce] = useState(0);

  // Focus + select on every mount. App remounts the bar (keyed) on each Ctrl+F,
  // so pressing the shortcut again re-focuses the input instead of doing nothing.
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // Unmount: drop both highlights from the registry.
  useEffect(() => {
    return () => {
      const support = highlightSupport();
      if (!support) return;
      support.registry.delete(FIND_HL);
      support.registry.delete(ACTIVE_HL);
    };
  }, []);

  // Debounced live search while typing. Pure DOM read + highlight registry
  // update — nothing here can move focus or interrupt IME.
  useEffect(() => {
    if (query === "") {
      rangesRef.current = [];
      setTotal(0);
      setActive(0);
      const support = highlightSupport();
      support?.registry.delete(FIND_HL);
      support?.registry.delete(ACTIVE_HL);
      return;
    }
    const timer = setTimeout(() => {
      if (composingRef.current) return;
      const support = highlightSupport();
      if (!support) {
        console.warn("[findbar] CSS Custom Highlight API unavailable");
        return;
      }
      // 全文档搜索（浏览器语义）：pane 头部的 session id / 状态栏都在 <main>
      // 外面，用 main 做根会漏掉它们，这里直接用 body；查找条自身被排除。
      const root = document.body;
      const ranges = collectRanges(root, query, MAX_MATCHES);
      rangesRef.current = ranges;
      setTotal(ranges.length);
      setActive(0);
      support.registry.set(FIND_HL, new support.Highlight(...ranges));
      support.registry.delete(ACTIVE_HL);
      // 浏览器行为：新查询从第一个匹配开始，并把它滚进视口。
      ranges[0]?.startContainer.parentElement?.scrollIntoView({ block: "center" });
      if (import.meta.env.DEV) console.debug(`[findbar] "${query}" -> ${ranges.length} match(es)`);
    }, 200);
    return () => clearTimeout(timer);
  }, [query, searchNonce]);

  // Active match: paint it with the accent highlight and keep it in view.
  useEffect(() => {
    const support = highlightSupport();
    if (!support) return;
    const range = rangesRef.current[active];
    if (!range) {
      support.registry.delete(ACTIVE_HL);
      return;
    }
    support.registry.set(ACTIVE_HL, new support.Highlight(range));
    range.startContainer.parentElement?.scrollIntoView({ block: "center" });
  }, [active, total]);

  const step = (delta: number) => {
    if (total === 0) return;
    setActive((i) => (i + delta + total) % total);
  };

  return (
    // stopPropagation: keys typed here must not reach the window-level shortcut
    // handlers (Escape would otherwise also close whichever dialog is behind).
    <div className="nd-findbar" onKeyDown={(e) => e.stopPropagation()}>
      <input
        ref={inputRef}
        value={query}
        placeholder={t("find.placeholder")}
        title={t("find.placeholder")}
        spellCheck={false}
        /* Windows 上 Chromium 按聚焦元素继承的 `lang` 强制同步输入法语言：文档是
           zh-CN 时一聚焦就被切成中文。显式声明 en，搜索框默认英文输入（搜日志/
           路径/标识符的主场景）；搜中文手动切输入法即可，本组件不再有任何抢焦点
           行为，切换后能一直保持。 */
        lang="en"
        onChange={(e) => setQuery(e.target.value)}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          setQuery(e.currentTarget.value);
          setSearchNonce((n) => n + 1);
        }}
        onKeyDown={(e) => {
          // IME 组词中的 Esc 是取消拼音，不是关查找条。
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onClose();
          } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
        }}
      />
      {query !== "" && total > 0 && (
        <span className="nd-findbar-count" role="status">
          {`${active + 1}/${total}`}
        </span>
      )}
      {query !== "" && total === 0 && (
        <span className="nd-findbar-count none" role="status">
          {t("find.noMatches")}
        </span>
      )}
      <button type="button" title="Shift+Enter" onClick={() => step(-1)} disabled={query === ""}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.5 10 8 5.5 12.5 10" />
        </svg>
      </button>
      <button type="button" title="Enter" onClick={() => step(1)} disabled={query === ""}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.5 6 8 10.5 12.5 6" />
        </svg>
      </button>
      <button type="button" title="Esc" onClick={onClose}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M4.5 4.5 11.5 11.5 M11.5 4.5 4.5 11.5" />
        </svg>
      </button>
    </div>
  );
}

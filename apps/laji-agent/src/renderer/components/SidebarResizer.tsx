/**
 * 侧栏右缘的拖拽条：按住左右拖就能改侧栏宽度。
 *
 * 侧栏走皮肤槽位（`sidebarFor`），根类名随皮肤变（`.nd-sidebar` / `.st-side` / `.fd-side`…），
 * 所以这里不认类名、只认位置 —— 拖拽条永远紧跟在 `.nd-shell` 里侧栏那一个兄弟节点后面。
 * 宽度直接内联到侧栏元素上，皮肤自己的 flex 规则照旧结账；拖过的宽度按皮肤分别记进
 * localStorage（每个皮肤一套比例，200px 的铁栏和 300px 的剧场面板不该共用一个值），
 * 下次启动原地恢复，双击回到当前皮肤的默认宽度。
 */
import { useCallback, useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

import { useT } from "../i18n";

const STORAGE_KEY = "nd.sidebar-width.v2";
/** 旧版只有一个全局宽度（键里不带皮肤）：升级后并发到当时用的那个皮肤名下，之后各记各的。 */
const LEGACY_KEY = "nd.sidebar-width.v1";
const MIN_WIDTH_PX = 200;
/** 侧栏最多吃掉窗口的这个比例，剩下的留给对话列。 */
const MAX_RATIO = 0.42;
/** 主区至少留这么宽，否则窗口一窄侧栏就把正文挤没了。 */
const MAIN_MIN_PX = 460;

function clampWidth(px: number): number {
  const viewportMax = Math.min(window.innerWidth * MAX_RATIO, window.innerWidth - MAIN_MIN_PX);
  const max = Math.max(MIN_WIDTH_PX, Math.round(viewportMax));
  return Math.round(Math.min(max, Math.max(MIN_WIDTH_PX, px)));
}

const storageKey = (skin: string) => `${STORAGE_KEY}.${skin}`;

function readNumber(key: string): number | null {
  const raw = window.localStorage.getItem(key);
  if (raw === null) return null;
  const px = Number(raw);
  return Number.isFinite(px) && px >= MIN_WIDTH_PX ? px : null;
}

function readStored(skin: string): number | null {
  try {
    const own = readNumber(storageKey(skin));
    if (own !== null) return own;
    const legacy = readNumber(LEGACY_KEY);
    if (legacy === null) return null;
    // 摘一次就搬完：不搬的话双击「恢复默认」会被旧值又顶回来。
    window.localStorage.setItem(storageKey(skin), String(legacy));
    window.localStorage.removeItem(LEGACY_KEY);
    return legacy;
  } catch {
    /* 隐私模式读不出来：当成没存过，用皮肤默认宽度 */
    return null;
  }
}

function store(skin: string, px: number | null): void {
  try {
    if (px === null) window.localStorage.removeItem(storageKey(skin));
    else window.localStorage.setItem(storageKey(skin), String(px));
  } catch {
    /* 写不进去就只在本次会话内生效 */
  }
}

/** `null` = 交还给皮肤（清掉内联样式）。 */
function applyWidth(el: HTMLElement | null, px: number | null): void {
  if (!el) return;
  if (px === null) {
    el.style.removeProperty("width");
    el.style.removeProperty("min-width");
    el.style.removeProperty("flex");
    return;
  }
  if (el.style.getPropertyValue("width") === `${px}px`) return;
  // `!important` 才盖得住把侧栏宽度钉死的皮肤（studio 就是 260px !important）。
  el.style.setProperty("width", `${px}px`, "important");
  el.style.setProperty("min-width", `${px}px`, "important");
  el.style.setProperty("flex", "0 0 auto", "important");
}

export function SidebarResizer({ skin }: { skin: string }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  const sidebarEl = () => (ref.current?.previousElementSibling as HTMLElement | null) ?? null;

  const widthWatch = useRef<{ mo: MutationObserver; el: HTMLElement } | null>(null);

  /* 每次渲染都贴一次：换肤会把侧栏整棵重挂，记下的宽度得跟着回到新元素上。 */
  useEffect(() => {
    const el = sidebarEl();
    if (!el) return;
    const sync = () => {
      const stored = readStored(skin);
      /* 收起态只剩一条图标轨，宽度归皮肤：内联 width 带 `!important`，
         会压掉皮肤的 `width: var(--aw-rail)`，收起后右边就空出一条。 */
      const collapsed = el.classList.contains("is-collapsed");
      applyWidth(el, stored === null || collapsed ? null : clampWidth(stored));
    };
    sync();
    /* 收起/展开是 Sidebar 自己翻 class，带不动本组件重渲染，所以盯属性变化。 */
    if (widthWatch.current?.el !== el) {
      widthWatch.current?.mo.disconnect();
      const mo = new MutationObserver(sync);
      mo.observe(el, { attributes: true, attributeFilter: ["class", "data-collapsible"] });
      widthWatch.current = { mo, el };
    }
  });

  useEffect(() => () => widthWatch.current?.mo.disconnect(), []);

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    delete e.currentTarget.dataset.dragging;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    const width = sidebarEl()?.getBoundingClientRect().width;
    if (width) store(skin, clampWidth(width));
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = sidebarEl();
    if (!el || e.button !== 0) return;
    // 折叠态只剩一条图标轨，没有「宽度」可拖。
    if (el.classList.contains("is-collapsed")) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startWidth: el.getBoundingClientRect().width };
    e.currentTarget.dataset.dragging = "1";
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    applyWidth(sidebarEl(), clampWidth(state.startWidth + (e.clientX - state.startX)));
  };

  const onDoubleClick = () => {
    store(skin, null);
    applyWidth(sidebarEl(), null);
  };

  const reset = useCallback(() => {
    store(skin, null);
    applyWidth(sidebarEl(), null);
  }, [skin]);

  return (
    <div
      ref={ref}
      className="nd-sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={t("sidebar.resize")}
      title={t("sidebar.resize")}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onDoubleClick}
      onKeyDown={(e) => {
        if (e.key === "Enter") reset();
      }}
    />
  );
}

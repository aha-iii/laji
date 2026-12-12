// 长会话时间线的「挂载窗口」：视口附近的轮次才真正挂载，远处的**已结束**轮次换成等高占位或一行
// 摘要，滚回去再挂载。这里省的是 React 协调（每次提交要重渲整条时间线），不是 layout/paint ——
// 后者 CSS 的 `content-visibility` 已经省掉了。
//
// 判定与渲染分开：判定是下面的纯函数 `computeMountedRunIds`，输入只有「视口坐标 + 各行的视口位置
// + 终态/pin 集合 + 高度缓存」，不碰 items。于是流式提交（items 每批都变）不会触发表格重算，滚动
// 时才按帧重判。
//
// 为什么照着 `useDeferredRunLoader` 写：那套（rAF 节流 + `[data-run-id]` 行测量 + 滚动/窗口 resize）
// 已经是仓库里「按视口邻近度判定」的既定范式，多造一套只会让两处几何语义漂移。

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import type { ConversationRenderMode } from "@laji/client-core/shared/conversation-prefs";

import { isSelectionHeld, subscribeSelectionHold } from "../selection-hold";

export type { ConversationRenderMode };

/** 行的视口坐标（`getBoundingClientRect` 的 top/bottom，相对视口而不是滚动内容）。 */
export interface RowRect {
  top: number;
  bottom: number;
}

export interface RunWindowInput {
  /** 链序（旧→新）。 */
  runIds: readonly string[];
  mode: ConversationRenderMode;
  viewport: RowRect;
  /** 每个 id 当前在 DOM 里的位置；量不到（行不在 DOM）表示它一定是挂载的，不参与卸载。 */
  rows: ReadonlyMap<string, RowRect>;
  /** 已结束的轮次才可能被卸载；其余一律常驻。 */
  terminalRunIds: ReadonlySet<string>;
  /** 带待决交互（approval/questions/plan）或用户点开过的一轮：常驻。 */
  pinned: ReadonlySet<string>;
  /** 卸载前必须缓存过的高度，否则占位撑不起原来的位置。 */
  cachedHeights: ReadonlyMap<string, number>;
  /** 上一次的判定结果：用来加迟滞，避免停在阈值上反复挂/卸。 */
  previouslyMounted: ReadonlySet<string>;
  lookaheadPx: number;
  /** 已挂载行要滑出多远才允许卸载（相对 lookahead 的额外余量）。 */
  unmountSlackPx?: number;
}

/** 与视口边缘的距离（已在扩展后的视口内为 0）。 */
function distanceToViewport(row: RowRect, viewport: RowRect): number {
  if (row.bottom < viewport.top) return viewport.top - row.bottom;
  if (row.top > viewport.bottom) return row.top - viewport.bottom;
  return 0;
}

/** 卸载余量：挂载判据比卸载判据更宽松，来回滚动经过阈值时才不会抖。 */
const DEFAULT_UNMOUNT_SLACK_PX = 240;

/**
 * 纯判定：返回这一帧应当挂载的 id 集合。
 *
 * 规则按优先级：非终态 / 带待决交互（pin）→ 常驻；视口 ± lookahead 内 → 挂载；否则只有
 * 「已缓存高度」才敢卸载 —— 没有高度就换成占位会让下方所有内容跳一下，比多渲一轮更糟。
 */
export function computeMountedRunIds(input: RunWindowInput): ReadonlySet<string> {
  const { runIds, mode, viewport, rows, terminalRunIds, pinned, cachedHeights } = input;
  // `full` 档是回退：全部挂载，等于加窗口化之前的行为。
  if (mode === "full") return new Set(runIds);
  const mountAt = input.lookaheadPx;
  const unmountAt = mountAt + (input.unmountSlackPx ?? DEFAULT_UNMOUNT_SLACK_PX);
  const mounted = new Set<string>();
  for (const id of runIds) {
    if (!terminalRunIds.has(id) || pinned.has(id)) {
      mounted.add(id);
      continue;
    }
    const rect = rows.get(id);
    // 量不到位置时按「在视口内」处理：首帧或行尚未落 DOM，此时卸载一定错。
    const distance = rect ? distanceToViewport(rect, viewport) : 0;
    const threshold = input.previouslyMounted.has(id) ? unmountAt : mountAt;
    if (distance <= threshold) {
      mounted.add(id);
      continue;
    }
    if (cachedHeights.has(id)) continue;
    mounted.add(id);
  }
  return mounted;
}

export interface UseRunMountWindowOptions {
  /** 滚动根；缺省或当前为空时退化为「全部挂载」（等于 `full` 的观感）。 */
  scrollRoot: RefObject<HTMLElement | null>;
  /** 链序（旧→新）。 */
  runIds: readonly string[];
  mode?: ConversationRenderMode;
  /** 已结束（可被卸载）的轮次。 */
  terminalRunIds: ReadonlySet<string>;
  /** 外部常驻集合（如带待决交互的轮次），与 `pin()` 的结果取并集。 */
  pinned?: ReadonlySet<string>;
  lookaheadPx?: number;
}

export interface RunMountWindow {
  mounted: ReadonlySet<string>;
  /** 传给行元素的 `ref`；同一个 id 返回稳定引用，避免每帧重挂观察器。 */
  registerRow(runId: string): (el: HTMLElement | null) => void;
  /** 让某一轮常驻（fold 档点击摘要展开）。 */
  pin(runId: string): void;
  /** 该轮最后一次测得的高度；占位用它撑起原来占的位置。 */
  heightOf(runId: string): number | undefined;
}

const DEFAULT_LOOKAHEAD_PX = 320;

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export function useRunMountWindow(options: UseRunMountWindowOptions): RunMountWindow {
  const { scrollRoot, runIds, terminalRunIds, pinned: externalPinned } = options;
  const mode = options.mode ?? "full";
  const lookaheadPx = options.lookaheadPx ?? DEFAULT_LOOKAHEAD_PX;

  // 首帧全部挂载：先让真实行落 DOM 并把高度量进缓存，下一帧才可能卸载。首次打开会话时时间线本就
  // 只有最近几轮（懒加载），这一步不会让首屏变贵。
  const [mounted, setMounted] = useState<ReadonlySet<string>>(() => new Set(runIds));
  const [ownPinned, setOwnPinned] = useState<ReadonlySet<string>>(() => new Set());

  const pinned = useMemo(() => {
    if (!externalPinned || externalPinned.size === 0) return ownPinned;
    const merged = new Set(externalPinned);
    for (const id of ownPinned) merged.add(id);
    return merged;
  }, [externalPinned, ownPinned]);

  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const heightsRef = useRef(new Map<string, number>());
  const rowElsRef = useRef(new Map<string, HTMLElement>());
  const rowFnRef = useRef(new Map<string, (el: HTMLElement | null) => void>());
  /**
   * Rows holding an embedded HTML preview (an `<iframe>`). Unmounting one of these does not just
   * cost a re-render: the frame is rebuilt from scratch on the way back, so the reader sees an empty
   * transparent hole for a frame, then the preview's height comes back through the bridge and the
   * content under it moves. Those rows stay mounted instead.
   */
  const frameRowsRef = useRef(new Set<string>());
  const observerRef = useRef<ResizeObserver | null>(null);

  // 高度缓存用 ResizeObserver 维护，而不是只在滚动时量：图片/代码块落下来会让一行在**静止**时变高，
  // 缓存滞后一步就会在卸载时撑错高度。
  const ensureObserver = useCallback((): ResizeObserver | null => {
    if (observerRef.current) return observerRef.current;
    if (typeof ResizeObserver === "undefined") return null;
    observerRef.current = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const id = el.getAttribute("data-run-id");
        if (!id) continue;
        const height = entry.contentRect.height;
        if (height > 0) heightsRef.current.set(id, height);
      }
    });
    return observerRef.current;
  }, []);

  const registerRow = useCallback(
    (runId: string): ((el: HTMLElement | null) => void) => {
      let fn = rowFnRef.current.get(runId);
      if (fn) return fn;
      fn = (el: HTMLElement | null) => {
        const prev = rowElsRef.current.get(runId);
        if (prev && prev !== el) {
          observerRef.current?.unobserve(prev);
          rowElsRef.current.delete(runId);
        }
        if (el) {
          rowElsRef.current.set(runId, el);
          ensureObserver()?.observe(el);
          if (el.querySelector("iframe")) frameRowsRef.current.add(runId);
          const height = el.getBoundingClientRect().height;
          if (height > 0) heightsRef.current.set(runId, height);
        }
      };
      rowFnRef.current.set(runId, fn);
      return fn;
    },
    [ensureObserver],
  );

  const pin = useCallback((runId: string) => {
    setOwnPinned((prev) => {
      if (prev.has(runId)) return prev;
      const next = new Set(prev);
      next.add(runId);
      return next;
    });
  }, []);

  useEffect(() => () => {
    observerRef.current?.disconnect();
    observerRef.current = null;
  }, []);

  // 会话切换时清掉本轮不再需要的 id，避免 Map 长期增长。
  const runKey = useMemo(() => runIds.join("\u0001"), [runIds]);
  useEffect(() => {
    const live = new Set(runKey === "" ? [] : runKey.split("\u0001"));
    for (const id of [...heightsRef.current.keys()]) if (!live.has(id)) heightsRef.current.delete(id);
    for (const [id, el] of [...rowElsRef.current]) {
      if (live.has(id)) continue;
      observerRef.current?.unobserve(el);
      rowElsRef.current.delete(id);
    }
    for (const id of [...rowFnRef.current.keys()]) if (!live.has(id)) rowFnRef.current.delete(id);
    for (const id of [...frameRowsRef.current]) if (!live.has(id)) frameRowsRef.current.delete(id);
  }, [runKey]);

  useEffect(() => {
    if (mode === "full") {
      setMounted((prev) => (sameIds(prev, new Set(runIds)) ? prev : new Set(runIds)));
      return;
    }
    const root = scrollRoot.current;
    if (!root) return;
    let frame = 0;
    const evaluate = (): void => {
      frame = 0;
      const box = root.getBoundingClientRect();
      const viewport: RowRect = { top: box.top, bottom: box.bottom };
      const live = new Set(runIds);
      const rows = new Map<string, RowRect>();
      for (const el of root.querySelectorAll("[data-run-id]")) {
        const id = el.getAttribute("data-run-id");
        if (!id || !live.has(id)) continue;
        const rect = el.getBoundingClientRect();
        rows.set(id, { top: rect.top, bottom: rect.bottom });
        // 占位行带的是缓存高度，重测不会改变它；只有真实行需要刷新缓存。
        if (mountedRef.current.has(id) && rect.height > 0) heightsRef.current.set(id, rect.height);
      }
      const next = computeMountedRunIds({
        runIds,
        mode,
        viewport,
        rows,
        terminalRunIds,
        // Keep the native selection's nodes mounted while the reader drags across turns.
        pinned: isSelectionHeld()
          ? new Set([...pinnedRef.current, ...frameRowsRef.current, ...mountedRef.current])
          : new Set([...pinnedRef.current, ...frameRowsRef.current]),
        cachedHeights: heightsRef.current,
        previouslyMounted: mountedRef.current,
        lookaheadPx,
      });
      if (!sameIds(mountedRef.current, next)) setMounted(next);
    };
    // 会话切换后新出现的轮次必须在同一帧挂上，不能等下一帧 —— 否则用户会看到一排占位闪一下。
    evaluate();
    const schedule = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(evaluate);
    };
    root.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const unsubscribeSelection = subscribeSelectionHold(schedule);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      root.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      unsubscribeSelection();
    };
  }, [mode, scrollRoot, runIds, terminalRunIds, pinned, lookaheadPx]);

  const heightOf = useCallback((runId: string) => heightsRef.current.get(runId), []);

  return { mounted, registerRow, pin, heightOf };
}

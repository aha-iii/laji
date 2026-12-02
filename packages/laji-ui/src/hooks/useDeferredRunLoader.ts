// 滚动到「未加载的相邻一轮」就把它取回来 —— 轮次导航条点击之外的按需加载入口。
//
// 懒加载打开会话时只回放最新一轮，其余轮次只留下骨架行（`RunPendingRows`）。用户往哪边滚，就在
// 那一边补：取回紧挨当前视口的那一轮后，它的邻居就成了新的相邻轮，于是「一路滚 = 一路补」，
// 没滚到的部分一次都不取。
//
// 为什么不按「链序最靠后的那一轮」取（原实现）：那种写法只认一个方向 —— 只有当未加载轮次全在
// 已加载区块**上方**时才对。实测里未加载轮次同时出现在下方（打开后新追加的轮次也是先播种、行
// 后到），于是往下滚永远不会触发加载。判据改成**几何上的最近**：视口上下两侧一视同仁，谁离视口
// 近就取谁，仍然是「一次只推进一轮」，daemon 压力不变。
//
// 为什么一次只取一轮：骨架行很矮，一屏里能同时看见十几行；若「有骨架行进入视口就取」，等于把
// 整条链一次加载回来 —— 正是要避免的开销。

import { useEffect, useRef, useState, type RefObject } from "react";

export interface DeferredRunLoaderOptions {
  scrollRef: RefObject<HTMLElement | null>;
  /** Chain-ordered run ids of the session on screen, oldest → newest. */
  runOrder: readonly string[];
  /** Turns the host has seeded but not requested yet. */
  deferredRunIds: ReadonlySet<string>;
  /** Lazy history must be on: without it the host never defers anything. */
  enabled: boolean;
  /** Ask the host to replay exactly this turn. The host ignores turns it already has. */
  onLoad: (runId: string) => void;
  /** How far before the viewport a placeholder starts loading. */
  lookaheadPx?: number;
}

const DEFAULT_LOOKAHEAD_PX = 320;

/** 与视口边缘的距离（已在视口内为 0），用来在若干骨架行里挑最近的那一轮。 */
function distanceToViewport(row: DOMRect, viewport: DOMRect): number {
  if (row.bottom < viewport.top) return viewport.top - row.bottom;
  if (row.top > viewport.bottom) return row.top - viewport.bottom;
  return 0;
}

/**
 * 离视口最近的**未加载**轮次，上下都算。
 *
 * 以几何距离为准而不是链序位置：`runOrder` 只用来保证同距时优先取更靠后（更新）的一轮，让
 * 「停在两轮之间」这种情形有确定结果，而不是随 DOM 顺序抖动。
 */
function nearestDeferredRun(
  root: HTMLElement,
  runOrder: readonly string[],
  deferred: ReadonlySet<string>,
): string | null {
  const viewport = root.getBoundingClientRect();
  const rank = new Map(runOrder.map((id, index) => [id, index] as const));
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  // 一次遍历取行，再逐行量距：轮次行只有几十个（不是事件行），一帧一次可接受。
  for (const row of root.querySelectorAll("[data-run-id]")) {
    const id = row.getAttribute("data-run-id");
    if (!id || !deferred.has(id)) continue;
    const distance = distanceToViewport(row.getBoundingClientRect(), viewport);
    // 距离相同时取链序更靠后（更新）的一轮：链序本身也是同距时的稳定打破者。
    const better =
      distance < bestDistance ||
      (distance === bestDistance && best !== null && (rank.get(id) ?? 0) > (rank.get(best) ?? 0));
    if (better) {
      best = id;
      bestDistance = distance;
    }
  }
  return best;
}

export function useDeferredRunLoader(options: DeferredRunLoaderOptions): void {
  const { scrollRef, runOrder, deferredRunIds, enabled, onLoad } = options;
  const lookaheadPx = options.lookaheadPx ?? DEFAULT_LOOKAHEAD_PX;
  /** 已发过请求的轮次：主机每次变化会重发清单，据此剪枝，不重复请求同一轮。 */
  const requested = useRef(new Set<string>());
  /** 已经为某个 id 重挂过一次观察器：行缺席只重试一帧，不然会自激。 */
  const retried = useRef(new Set<string>());
  /** 当前该盯住的未加载轮次：视口最近的那一轮，滚动时重算。 */
  const [target, setTarget] = useState<string | null>(null);
  /** 用来在一帧后重挂观察器：会话切换时清单先到、时间线行后到。 */
  const [arm, setArm] = useState(0);
  /** 最新一次回调，避免因回调身份变化重挂观察器。 */
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;

  // 已经不在延迟清单里的 id 说明它已被加载，剪掉避免本集合无限增长。
  useEffect(() => {
    for (const id of [...requested.current]) {
      if (!deferredRunIds.has(id)) requested.current.delete(id);
    }
    for (const id of [...retried.current]) {
      if (!deferredRunIds.has(id)) retried.current.delete(id);
    }
  }, [deferredRunIds]);

  // 视口最近的那一轮：滚动时按帧重算，清单/链序变化时也重算一次（新补回来的那一轮会因此让位
  // 给它的邻居，于是继续滚就继续补）。
  useEffect(() => {
    if (!enabled) {
      setTarget(null);
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    let frame = 0;
    const evaluate = (): void => {
      frame = 0;
      const next = nearestDeferredRun(root, runOrder, deferredRunIds);
      setTarget((current) => (current === next ? current : next));
    };
    const schedule = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(evaluate);
    };
    // 初值不能只等滚动事件：清单可能是在页面静止时到达的。
    schedule();
    root.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      root.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [enabled, scrollRef, runOrder, deferredRunIds]);

  useEffect(() => {
    if (!enabled || target === null || requested.current.has(target)) return;
    const root = scrollRef.current;
    const row = root?.querySelector(`[data-run-id="${CSS.escape(target)}"]`) ?? null;

    const request = (): void => {
      if (requested.current.has(target)) return;
      requested.current.add(target);
      onLoadRef.current(target);
    };

    if (typeof IntersectionObserver === "undefined") {
      request();
      return;
    }

    if (!(row instanceof HTMLElement)) {
      // 行还不在 DOM 里有两种可能：清单比时间线先到（下一帧就有行，得重挂观察器，否则这一轮
      // 再也不会被观察）；或者是折进别的行的占位（续写、计划子轮、委派子代理），它永远没有
      // 自己的行。等一帧再判：前者重挂，后者直接取。
      if (retried.current.has(target)) {
        request();
        return;
      }
      retried.current.add(target);
      const frame = requestAnimationFrame(() => setArm((n) => n + 1));
      return () => cancelAnimationFrame(frame);
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) request();
      },
      { root, rootMargin: `${lookaheadPx}px 0px ${lookaheadPx}px 0px`, threshold: 0 },
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, [enabled, target, scrollRef, lookaheadPx, deferredRunIds, arm]);
}

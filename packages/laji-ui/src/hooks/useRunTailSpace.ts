import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";

import { isTerminalStatus } from "@laji/client-core/shared/events";
import type { ConversationState } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

import { isSelectionHeld } from "../selection-hold";

/**
 * 让**正在跑的这一轮**「落在视口顶部」。
 *
 * 问题：滚动区只能滚到 `scrollHeight - clientHeight`，而最新一轮永远贴着内容的末尾。于是一轮刚开
 * 始、内容还很短的时候，它离视口顶部差着整整一屏 —— 贴底写进去的读者看到的是「接在上一轮末尾
 * 的一段话」，开新的一轮时视口几乎不动，多轮会话于是连成一片。
 *
 * 做法：给最新一轮自己补一段 `clientHeight - 自身内容高` 的底部留白。补白之后
 * `max = 内容高 - 轮次高 = 该轮的行首位置`，也就是说**贴底在几何上就等于「这一轮的提问行在视口
 * 顶部」**，不需要额外加一次跳转，也不必和跟随/拉走/锚定那套状态机抢 `scrollTop`。
 *
 * 这一轮长到一屏以上时补白自然归零，跟随底部的行为和改动前一模一样；它一结束（终态）补白立刻撤
 * 掉，历史会话的观感也不变 —— 只有「正在跑的那一轮」享受这段留白。
 *
 * 只写行内 `padding-bottom`，不加 DOM、不改布局：`.run` 本身没有背景，留白在视觉上就是空的。
 */
export function useRunTailSpace(
  scrollRef: RefObject<HTMLElement | null>,
  conversation: ConversationState,
): () => void {
  /** 非终态的轮次：只有它们值得占住视口顶部。 */
  const activeRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const run of normalizeConversationState(conversation).runs) {
      if (!isTerminalStatus(run.status)) ids.add(run.runId);
    }
    return ids;
  }, [conversation]);
  const activeRunIdsRef = useRef(activeRunIds);
  activeRunIdsRef.current = activeRunIds;
  /** 当前被写过补白的行，以及写进去的高度（用来把它从 `offsetHeight` 里扣掉）。 */
  const applied = useRef<{ el: HTMLElement; px: number } | null>(null);
  /**
   * 公式里没算进去的东西：滚动区和内容容器自身的内边距。贴底时按实测残差把它量出来，
   * 之后每次直接减掉 —— 差十几像素就是行首被视口上沿切掉一条。
   */
  const bias = useRef(0);
  /** 校正要等跟随底部把我们推到底的那一帧，只排一个。 */
  const pendingFrame = useRef(0);

  const sync = useCallback(() => {
    const root = scrollRef.current;
    let tail: HTMLElement | null = null;
    if (root !== null) {
      const rows = root.querySelectorAll<HTMLElement>("[data-run-id]");
      tail = rows.length > 0 ? rows[rows.length - 1] : null;
    }
    const previous = applied.current;
    // 补白换了主人（新的一轮出现 / 滚动区重建）：先撤掉旧的，否则下面量到的是自己写进去的高度。
    if (previous !== null && previous.el !== tail) {
      previous.el.style.paddingBottom = "";
      applied.current = null;
    }
    if (root === null || tail === null) return;
    const own = applied.current !== null && applied.current.el === tail ? applied.current.px : 0;
    const viewportHeight = root.clientHeight;
    /**
     * 亚像素测量。`offsetHeight` 是取整的，配上逐帧 `ceil` 会让补白在 n / n+1 之间来回跳，
     * 贴底写入跟着跳 1px —— 流式期间就是「整屏每几帧上下抖一下」（真机 Chromium 实测 220 帧里
     * 117 帧行首在动）。内容高度只有半个像素的变化本来就不该被放大成一次布局变化。
     */
    const contentHeight = tail.getBoundingClientRect().height - own;
    const active = activeRunIdsRef.current.has(tail.dataset.runId ?? "");
    /**
     * 偏差必须有上界。它量的是「最后一轮之后还剩多少内容」，物理上不可能有半屏 —— 一旦（某次异常
     * 测量）越过半屏，`H - 内容高 - bias` 会被一直夹在 0：补白没了，这一轮回到贴底，而下面的
     * early return 又让它永远没有重新测量的机会。夹在这里，补白就总有写出来的一天。
     */
    const boundedBias = Math.min(Math.max(0, bias.current), viewportHeight / 2);
    const space = active ? Math.max(0, viewportHeight - contentHeight - boundedBias) : 0;
    /**
     * 读者是不是本来就贴在底部 —— 必须在写补白**之前**判定。补白一写 `max` 就变大，写完再量只会
     * 得到「没贴底」，校正就再也不会发生了。
     */
    const distanceBefore = root.scrollHeight - viewportHeight - root.scrollTop;
    const atBottom = distanceBefore <= 1;
    // 半个像素以内不动 DOM：写进去的差异看不见，但每帧摸一次样式足以让滚动器重排。
    const wrote = Math.abs(space - own) > 0.5;
    if (wrote) {
      const written = space > 0 ? Math.round(space * 100) / 100 : 0;
      tail.style.paddingBottom = written > 0 ? `${written}px` : "";
      applied.current = written > 0 ? { el: tail, px: written } : null;
      // 刚补上全文时还没贴底（`max` 还差这一屏），下面这一段会自己把我们推到底：再量一次。
      // 判据必须用**写补白之前**的 `distanceBefore` —— 写完再读 `scrollHeight` 时它已经含了这
      // 一屏，条件恒为假，复核帧永远不会排上（那正是「只有宿主顺手写了一次 scrollTop 才落位」）。
      if (space > 0 && !atBottom && pendingFrame.current === 0 &&
          distanceBefore <= space + 1) {
        pendingFrame.current = requestAnimationFrame(() => {
          pendingFrame.current = 0;
          sync();
        });
      }
    }
    /**
     * 落位由自己完成，不等宿主的跟随帧。原来只在 `atBottom`（距离 ≤ 1px）时落位，可补白恰好是
     * 写在这一帧的：此刻 `max` 刚涨了一屏，距离必然是一屏，于是「贴底在几何上等于行首贴顶」这
     * 个前提要等别人来兑现 —— 宿主那一帧没写（读者被判定没在跟随、或提交顺序不同），这一轮的
     * 行首就留在视口下方，长会话里就是「新的一轮没有定位到最上面」。
     *
     * 只接管「新一轮第一次补上」：此前这一行没有补白（`own === 0`），所以此刻的 `distanceBefore`
     * 描述的是补白前的位置，而落位是这个新开场的必要一步。此后（`own > 0`）的涨缩交给 `atBottom`，
     * 免得把在最后一屏内上滚的读者每帧拽回底部。
     */
    const shouldLand = atBottom || (wrote && own === 0 && distanceBefore <= space + 1);
    if (space <= 0 || !shouldLand || isSelectionHeld()) return;
    // 读者盯着尾部，所以现在（补过一记贴底之后）量到的就是行首的残差：把它归零，并把残差记成
    // 固定偏差，下一次直接用公式算对，不会每帧写两回。
    root.scrollTop = root.scrollHeight;
    const rawGap =
      tail.getBoundingClientRect().top - root.getBoundingClientRect().top - root.clientTop;
    // 超过半屏的残差不是「偏差有出入」，是这一次测量本身没意义（行不在预期位置）。把偏差归零而
    // 不是记进 `bias`：一次坏测量不该变成此后每一轮都带着的常数。
    if (Math.abs(rawGap) > viewportHeight / 2) {
      bias.current = 0;
      return;
    }
    // 半像素死区：把 ±0.6px 的残差反复记成 1px 偏差，是另一个逐帧振荡源。
    if (Math.abs(rawGap) < 1.5) return;
    const gap = Math.round(rawGap * 2) / 2;
    bias.current -= gap;
    const corrected = Math.max(0, space + gap);
    const written = corrected > 0 ? Math.round(corrected * 100) / 100 : 0;
    tail.style.paddingBottom = written > 0 ? `${written}px` : "";
    applied.current = written > 0 ? { el: tail, px: written } : null;
    // 补白变了，`max` 跟着变；再贴一次，行首才真的落在视口顶部。
    root.scrollTop = root.scrollHeight;
  }, [scrollRef]);

  // 每次提交都先算好，再让跟随/落地那几处写 `scrollTop` —— 它们量到的 `scrollHeight` 必须已经含补白。
  useLayoutEffect(() => {
    sync();
  });

  // 提交之后还会长：图片解码、代码块挂载、行内高度重同步。内容盒子一变大就重算补白。
  useEffect(() => {
    const root = scrollRef.current;
    if (root === null) return;
    const ro = new ResizeObserver(() => sync());
    ro.observe(root);
    let watched: Element | null = null;
    const watchContent = () => {
      const content = root.firstElementChild;
      if (content === null || content === watched) return;
      ro.observe(content);
      watched = content;
    };
    watchContent();
    // 空时间线时 `Conversation` 返回 null，整棵子树会被重建，一次性观察会盯着一个已脱离的节点。
    const mutations = new MutationObserver(watchContent);
    mutations.observe(root, { childList: true });
    return () => {
      ro.disconnect();
      mutations.disconnect();
    };
  }, [scrollRef, sync]);

  // 卸载或换会话时把留白还回去，别把行内样式留给下一棵树。
  useEffect(
    () => () => {
      if (pendingFrame.current !== 0) {
        cancelAnimationFrame(pendingFrame.current);
        pendingFrame.current = 0;
      }
      const previous = applied.current;
      if (previous !== null) previous.el.style.paddingBottom = "";
      applied.current = null;
    },
    [],
  );

  return sync;
}

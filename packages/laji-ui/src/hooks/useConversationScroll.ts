import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import type { ConversationState } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

import { hasPendingHistory, type DeferredRunIds } from "../history-arrival";
import { isSelectionHeld } from "../selection-hold";
import { useHistoryLanding } from "./useHistoryLanding";
import { useRunTailSpace } from "./useRunTailSpace";

/** Distance from the bottom (px) within which streaming output keeps auto-scrolling. */
const STICK_TO_BOTTOM_PX = 48;

/**
 * 「长高之前读者离底部多远」超过它就拒绝追底。
 *
 * 追底（`pin`）的正当场景只有一种：读者贴着底部看内容长出来。高度回授（内嵌 HTML 预览从
 * 320px 撑到真实高度、图片落地、代码块着色完成）也会走到同一个入口，而那时读者可能已经上滑去
 * 看旧内容了；他那一侧的滚动又常常留不下手势（滚轮落在 iframe 里）。把视口写成 `max` 就是把他
 * 一格一格往回拉 —— 上滑时反复被拉回最后一条，看上去就是闪。几十像素的余量留给行间 margin 与
 * 亚像素误差。
 */
const PIN_TRUST_PX = 24;

/** Distance from the top (px) within which the pane asks the host for older turns. */
const NEAR_TOP_PX = 240;

/**
 * Drift (px) above which the manual anchor correction is applied.
 *
 * Chromium's own scroll anchoring already holds the visible row still while rows land above it, so
 * this correction is a fallback for what it cannot see: `content-visibility` rows, whose height is
 * only known once they enter the viewport, and `overflow-anchor` opted out of anywhere in the tree.
 * The threshold keeps the two from stacking — a healthy anchor reports sub-pixel drift, and
 * correcting that again would double the offset.
 */
const ANCHOR_DRIFT_PX = 4;

/** 探错点的起点：滚动区顶边往里 4px。 */
const ANCHOR_PROBE_START_PX = 4;

/** 探错点遇到空隙时的步长（px）。行间 margin 比它小，所以空点顶多连跳几步就落到行上。 */
const ANCHOR_PROBE_STEP_PX = 24;

/** 探到滚动区底边为止，留 1px 余量。顶部整屏都是「等内容」的骨架行是常态（骨架行只有几十
 * 像素高、一屏能排十几个），而错点只有落在读者看得见的范围内才有意义。 */
const ANCHOR_PROBE_FLOOR_PX = 1;

/**
 * How long after a gesture a scroll event still counts as the reader's.
 *
 * `onScroll` cannot tell our writes from the reader's: the browser fires the same event for both,
 * and a write coalesced into the current offset fires none at all. What it *can* look at is whether
 * a gesture just happened — that window is the only reliable separator between the two.
 */
const USER_INPUT_WINDOW_MS = 400;

/**
 * 「视口上移 = 读者拉走」这条判定必须**方向感知**。
 *
 * 运行中的会话每隔几秒就有一行在视口上方收尾变矮（shell 行完成收起、content-visibility 行按真实
 * 高度重同步），浏览器随之把 `scrollTop` 下调（原生锚定或越界钳制）。这产生的上移事件与读者的
 * 手势无法从事件本身区分 —— 但可以看**最后那记滚轮的方向**：读者正在向下追底（deltaY>0）时，
 * 上移几乎必然是上方内容收缩的连带调整，不是拉走；此时解除跟随，下一批流式输出就把底部甩出
 * 视口，读者再滚、再被解除 —— 表现为「滚到底也不跟，切一次会话才恢复」（切会话会重置全部
 * 跟随状态）。所以：向下滚轮后的窗口期内，上移不解除跟随；滚轮向上或按下/键盘（无法判向）仍按
 * 拉走处理。 */

export interface ConversationScrollOptions {
  /**
   * Session identity (`sessionRootRunId`). Switching sessions pins the viewport to the newest
   * turn: `runs.length` alone cannot carry that signal, because the session opened next is
   * often *shorter*, and a shrink is exactly what the follow effect below ignores.
   */
  sessionKey?: string | null;
  /** Scrollport reached the top: the pane may want the next older turns (lazy history). */
  onReachTop?: () => void;
  /**
   * Turns the host has seeded but deliberately not requested yet (lazy loading). They are not
   * "history on its way", so neither the opening hold nor the follow guard may wait for them.
   */
  deferredRunIds?: DeferredRunIds;
}

/**
 * Row at the top edge of the scrollport, with the y it has right now.
 *
 * `elementsFromPoint` rather than a scan of the rows: a session can hold thousands of them and this
 * runs on every commit and every scroll event. The plural form is what handles an overlay sitting
 * over the row (the turn rail) — the first hit that belongs to a turn is the one the reader sees.
 *
 * 顶边常常正好落在**两条轮次之间的空隙**上（行间 margin）：那个点上没有任何 `[data-run-id]`
 * 元素，探一次就丢掉错点。而丢错点的代价很大 —— 下一次提交（正好是上面插内容的那些提交）不再
 * 做补偿，读者眼前的内容直接被整套推下去。所以从顶边往里按固定步长往下扫，取第一个命中的轮次。
 *
 * 这个轮次还得是**内容已经稳定**的那一个：还在等内容的骨架行（`data-run-pending`）加载完是就
 * 地长高，它自己的 top 一动不动 —— 拿它当错点时记下的位移是 0，补偿照旧不发生，而读者眼前那段
 * 骨架下面的正文被整套顶走。命中骨架就越过它接着往下扫。
 */
function readVisibleRow(el: HTMLElement): { el: HTMLElement; y: number } | null {
  const box = el.getBoundingClientRect();
  // 横向也得探多个位置：`.chat-rail-wrap` 是 `margin: 0 auto` 居中，窗口一宽就在滚动容器里
  // 留出两侧空白，左内侧 24px 落在正文之外 —— 那个点上没有任何 `[data-run-id]`，5 个 dy 会
  // 全部探空。锚点于是再也记不下来，上面插进来的轮次就把读者眼前的内容整套推下去。
  // 中点在任何居中的 rail 里都必然落在正文内，作为第二个采样点。
  const inset = Math.min(24, box.width / 2);
  const xs = inset >= box.width / 2 ? [box.left + inset] : [box.left + inset, box.left + box.width / 2];
  const limitY = box.bottom - ANCHOR_PROBE_FLOOR_PX;
  for (const x of xs) {
    let probeY = box.top + ANCHOR_PROBE_START_PX;
    while (probeY <= limitY) {
      const row = rowAtPoint(el, x, probeY);
      if (row === null) {
        // 空隙：往前挪一步再探。
        probeY += ANCHOR_PROBE_STEP_PX;
        continue;
      }
      if (row.querySelector("[data-run-pending]") === null) {
        return { el: row, y: row.getBoundingClientRect().top };
      }
      // 骨架行：它自己的高度不作数，越过它接着往下找。
      probeY = row.getBoundingClientRect().bottom + 1;
    }
  }
  return null;
}

/** 该点最上面那个属于某一轮的节点（命中栈里第一个 `[data-run-id]` 就是读者看到的那一行）。 */
function rowAtPoint(scroller: HTMLElement, x: number, y: number): HTMLElement | null {
  for (const node of document.elementsFromPoint(x, y)) {
    const row = node.closest("[data-run-id]");
    if (row instanceof HTMLElement && scroller.contains(row)) return row;
  }
  return null;
}

/**
 * Follow the conversation bottom without latching the scrollport.
 *
 * Writing `scrollTop = scrollHeight` on every transcript update, including when
 * already at the bottom, fights the wheel. On Windows that leaves the scroll
 * node ignoring further deltas until the session view is recreated.
 * `scrollIntoView({ behavior: "smooth" })` on each update does the same: the
 * animation never finishes while tokens arrive, so the wheel stays swallowed.
 */
export function useConversationScroll(
  conversation: ConversationState,
  focusRunId: string | null,
  options: ConversationScrollOptions = {},
) {
  const sessionKey = options.sessionKey ?? null;
  const deferred = options.deferredRunIds;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const userPulledAway = useRef(false);
  const runCountRef = useRef(normalizeConversationState(conversation).runs.length);
  /**
   * 正在跑的那一轮自己补出「一屏减自身高度」的底部留白，于是**贴底就等于把它的提问行顶到视口
   * 顶部**：新一轮开场时视口随之上移一屏、时间线往下流，而它长过一屏之后补白归零，跟随底部的
   * 行为与以前完全一致。必须排在下面的落地/跟随效应之前，那些写入量到的 `scrollHeight` 才含补白。
   */
  useRunTailSpace(scrollRef, conversation);
  const followFrame = useRef(0);
  /**
   * Timestamp of the last gesture that could move the scrollport: a wheel, a pointer press anywhere
   * in the pane (a scrollbar drag reports one), a touch, or a key. Only a scroll that follows one of
   * these is the reader's. The flag this replaces could not express that: it had to be cleared by
   * the *next* scroll event, and a write that lands on the offset already in place fires no event,
   * so the flag stuck and swallowed the reader's next gesture instead.
   */
  const lastUserInputAt = useRef(0);
  /**
   * 最后一记**向下**滚轮的时刻。`onScroll` 用它区分「追底途中的上移」（上方内容收缩的连带调整，
   * 不能当拉走）和真正的向上手势 —— 见 `USER_INPUT_WINDOW_MS` 注释。
   */
  const lastWheelDownAt = useRef(0);
  /**
   * 最后一记**无法判向**的手势（滚动条拖拽 pointerdown、触摸、键盘 PageUp/方向键）。这些手势
   * 之后发生的上移仍按读者拉走处理，保住旧判定对非滚轮手势的全部覆盖。
   */
  const lastHardGestureAt = useRef(0);
  /**
   * Last `scrollTop` seen by `onScroll`. Our own writes only ever move the viewport forward (to the
   * bottom), so a *decrease* between two events is the user — whatever produced it: wheel,
   * scrollbar drag, touch, PageUp. Watching the wheel alone left every other gesture with
   * `stickToBottom` still armed, and the next arriving batch pulled the reader back to the last
   * turn.
   */
  const lastScrollTop = useRef(0);
  /**
   * Geometry the previous scroll event saw. A scrollport can move without a gesture *and* without
   * any content change — a wheel over an embedded HTML preview scrolls this pane through the scroll
   * chain while its `wheel` stays inside the iframe — and that movement has to be read as the
   * reader's. Content-driven adjustments (tail space clearing, a grown viewport, images decoding)
   * all move one of these two numbers, so an unchanged pair separates the two cases.
   */
  const lastScrollHeight = useRef(0);
  const lastClientHeight = useRef(0);
  /** 滚动停止后清理 `<html data-scroll-active>` 的定时器。 */
  const scrollActiveTimer = useRef<number | null>(null);
  /**
   * Row the reader is looking at, with the viewport y it had when recorded.
   *
   * Lazy history inserts turns *above* the viewport, and a scrollport keeps its `scrollTop` through
   * that insertion: every row the reader was looking at moves down by the height inserted above it.
   * That is what reads as "the session scrolled itself back to the bottom". The append-only model
   * never needed this ref; a prepending one cannot do without it.
   */
  const anchor = useRef<{ el: HTMLElement; y: number } | null>(null);
  // Latest callbacks/state for the stable `onScroll` handler and the session-switch effect.
  const onReachTopRef = useRef(options.onReachTop);
  const conversationRef = useRef(conversation);
  useEffect(() => {
    onReachTopRef.current = options.onReachTop;
    conversationRef.current = conversation;
  });

  const pinToBottom = useCallback(() => {
    stickToBottom.current = true;
    userPulledAway.current = false;
  }, []);

  const cancelFollow = useCallback(() => {
    if (followFrame.current !== 0) {
      cancelAnimationFrame(followFrame.current);
      followFrame.current = 0;
    }
  }, []);

  /**
   * 这次长高之前，读者是不是本来就贴着底。
   *
   * 追底（pin / follow）只该服务「读者在底部看内容长出来」。可是高度也会在读者早已上滑去看旧内容
   * 时回授进来 —— 内嵌 HTML 预览从 320px 撑到真实高度、图片解码、代码块着色完成。这类变化与读者
   * 无关，把他写回 `max` 等于一格一格往回拽，上滑时看上去就是闪。
   *
   * 用上一次滚动事件记下的几何算「长高之前离底部多远」：流式输出里读者贴底时这个距离≈0（pin
   * 每写一次就产生一条 scroll 记录），所以对正常跟随没有影响；只有读者真的离开过底部才会超过
   * `PIN_TRUST_PX`。
   */
  const wasAtBottomBefore = useCallback((node: HTMLElement): boolean => {
    const prevHeight = lastScrollHeight.current;
    // 还没有任何滚动记录（会话刚打开、内容刚刚出现）：没有依据，按旧行为追底。
    if (prevHeight <= 0 || node.scrollHeight <= prevHeight) return true;
    return prevHeight - lastClientHeight.current - lastScrollTop.current <= PIN_TRUST_PX;
  }, []);

  /**
   * Keep the row the reader is looking at where it was while older turns land above it.
   *
   * Runs after every commit: correct first, then record a fresh anchor for the next commit. That
   * order is what makes the pair composable — the y stored here always describes the DOM as it is
   * now, so the correction the next commit applies is exactly the height inserted above the anchor,
   * and nothing else.
   */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const seen = anchor.current;
    anchor.current = null;
    const reading = userPulledAway.current && !stickToBottom.current;
    if (seen && reading && seen.el.isConnected && !isSelectionHeld()) {
      const drift = seen.el.getBoundingClientRect().top - seen.y;
      // Positive drift means rows were inserted above it; a negative one is our own pin write, which
      // the follow path already owns.
      if (drift > ANCHOR_DRIFT_PX) el.scrollTop += drift;
    }
    // While following the bottom there is nothing to preserve: the pin rewrites the offset on every
    // resize, so an anchor recorded there would only measure the pin's own writes.
    if (reading) {
      // 探不到新错点时退回旧错点的**当前坐标**（元素还在 DOM 里，重新量一次即可）：直接置 null
      // 等于告诉下一个提交「无需补偿」，恰好是上面要插内容的那一批。
      anchor.current =
        readVisibleRow(el) ??
        (seen && seen.el.isConnected ? { el: seen.el, y: seen.el.getBoundingClientRect().top } : null);
    }
  });

  /**
   * Record every gesture that could move the scrollport, so `onScroll` can tell the reader's
   * scrolling from ours. `pointerdown` is what covers a scrollbar drag; `keydown` on the window
   * covers PageUp/PageDown/arrows, which scroll the pane even when nothing inside it has focus.
   */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const markGesture = () => {
      const now = performance.now();
      lastUserInputAt.current = now;
      lastHardGestureAt.current = now;
    };
    const markWheel = (e: WheelEvent) => {
      const now = performance.now();
      lastUserInputAt.current = now;
      if (e.deltaY > 0) lastWheelDownAt.current = now;
    };
    el.addEventListener("wheel", markWheel, { passive: true });
    el.addEventListener("pointerdown", markGesture, { passive: true });
    el.addEventListener("touchstart", markGesture, { passive: true });
    window.addEventListener("keydown", markGesture, { passive: true });
    return () => {
      el.removeEventListener("wheel", markWheel);
      el.removeEventListener("pointerdown", markGesture);
      el.removeEventListener("touchstart", markGesture);
      window.removeEventListener("keydown", markGesture);
    };
  }, []);

  /**
   * Late layout is not a conversation change.
   *
   * The transcript keeps growing after its last React commit: inline images get their real height
   * once they decode, code blocks finish mounting, media cards resolve. A session with many turns
   * has many of those, and the viewport silently ends up above the newest turn — the follow effect
   * only runs on conversation updates and never hears about it, so "stick to bottom" quietly stops
   * being true while the user has done nothing. Watching the transcript's own box is what keeps a
   * finished turn reachable at the bottom.
   */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const pin = () => {
      // Fires during the opening hold too. A replay batch resizes the transcript long after its own
      // React update, and staying pinned through that is what keeps a session that is still landing
      // at its newest turn without ever showing a scroll animation.
      if (!stickToBottom.current || userPulledAway.current) return;
      // 读者在时间线上选字时不追底：每帧改写 scrollTop 会把鼠标下方的文字挪走，拖选的锚点跟着跑。
      if (isSelectionHeld()) return;
      // Written straight from the observer rather than from a follow frame: a ResizeObserver
      // callback runs inside the frame's rendering update, *before* the paint, while a
      // `requestAnimationFrame` queued here lands after it. Deferred, the pane gets painted at the
      // grown content's top — the newest turn's head — and only then drops to the bottom, which on
      // opening a session reads as "it went to the last turn and then jumped away". `cancelFollow`
      // runs first so a follow frame queued by an earlier commit cannot fight this write.
      cancelFollow();
      const node = scrollRef.current;
      if (!node || !stickToBottom.current || userPulledAway.current) return;
      if (!wasAtBottomBefore(node)) {
        stickToBottom.current = false;
        return;
      }
      const max = node.scrollHeight - node.clientHeight;
      if (max - node.scrollTop > 1) node.scrollTop = max;
    };
    const ro = new ResizeObserver(pin);
    ro.observe(el);
    let observedContent: Element | null = null;
    const watchContent = () => {
      const content = el.firstElementChild;
      if (content === null || content === observedContent) return;
      ro.observe(content);
      observedContent = content;
    };
    watchContent();
    // The transcript subtree is rebuilt when a session is opened (`Conversation` returns null for
    // an empty timeline), so a one-shot observation would watch a detached node.
    const mutations = new MutationObserver(watchContent);
    mutations.observe(el, { childList: true });
    window.addEventListener("resize", pin);
    return () => {
      ro.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", pin);
      if (scrollActiveTimer.current !== null) {
        window.clearTimeout(scrollActiveTimer.current);
        scrollActiveTimer.current = null;
        delete document.documentElement.dataset.scrollActive;
      }
    };
  }, [cancelFollow, wasAtBottomBefore]);

  /**
   * Wheel paths that never reach the scrollport's own `wheel` listener.
   *
   * The composer gutter / padding is inside the same column but outside the scrollport, so a wheel
   * there is chained in by hand. An embedded HTML preview is worse: it is an iframe, its `wheel`
   * does not cross the document boundary at all, so the preview's bridge posts the delta out and
   * re-dispatches it as `laji:wheel-chain` on the frame element (see `WidgetBlockView`).
   *
   * Both end in the same write and the same direction bookkeeping as a native wheel: the scroll
   * events they produce must read as the reader's in `onScroll` instead of as a stranger's.
   */
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;

    const applyWheelDelta = (deltaY: number): boolean => {
      const max = scrollEl.scrollHeight - scrollEl.clientHeight;
      if (max <= 0) return false;
      const next = Math.max(0, Math.min(max, scrollEl.scrollTop + deltaY));
      if (next === scrollEl.scrollTop) return false;
      scrollEl.scrollTop = next;
      // 与滚动区内的 wheel 监听同一套方向记录：这条链上的写入产生的 scroll 事件同样要能
      // 被 `onScroll` 判成「向下追底」，而不是无手势的陌生滚动。
      const now = performance.now();
      lastUserInputAt.current = now;
      if (deltaY > 0) lastWheelDownAt.current = now;
      if (deltaY < 0) {
        userPulledAway.current = true;
        stickToBottom.current = false;
        cancelFollow();
      }
      return true;
    };

    const onChainedWheel = (e: Event) => {
      const detail = (e as CustomEvent<{ deltaY?: unknown; mark?: unknown }>).detail;
      const delta = detail?.deltaY;
      if (typeof delta !== "number" || !Number.isFinite(delta) || delta === 0) return;
      if (detail.mark === true) {
        // 预览自己滚得动：父级不跟着动，但这记滚轮是读者打的，账仍要记 —— 否则它一滚到边界，
        // 接着发生的滚动链在 `onScroll` 里就是「无手势上移」，跟随底部不会解除。
        const now = performance.now();
        lastUserInputAt.current = now;
        if (delta > 0) {
          lastWheelDownAt.current = now;
        } else {
          userPulledAway.current = true;
          stickToBottom.current = false;
          cancelFollow();
        }
        return;
      }
      applyWheelDelta(delta);
    };
    scrollEl.addEventListener("laji:wheel-chain", onChainedWheel);
    const detach = () => scrollEl.removeEventListener("laji:wheel-chain", onChainedWheel);

    const column = scrollEl.closest<HTMLElement>(".chat-column");
    if (!column) return detach;

    const canScrollSelf = (node: HTMLElement) => {
      const oy = getComputedStyle(node).overflowY;
      if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") return false;
      return node.scrollHeight > node.clientHeight + 1;
    };

    const onWheel = (e: WheelEvent) => {
      if (e.defaultPrevented || e.ctrlKey) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (scrollEl.contains(target)) {
        // 原生滚动自己走（这里再写 scrollTop 会和滚动锚定打架），但这记滚轮仍是读者打的手势，
        // 账必须记：`onScroll` 靠 `lastUserInputAt` 把上移认成「读者拉走」。
        // 不记的话，只要几何在动（流式输出、图片解码、尾部留白重算），`silentUpward` 那条
        // 兜底就失效、跟随底部不解除 —— 观感就是「往上滚，页面自己滑回最后一条」。
        const now = performance.now();
        lastUserInputAt.current = now;
        if (e.deltaY > 0) lastWheelDownAt.current = now;
        return;
      }

      let node: Element | null = target;
      while (node && node !== column) {
        if (node instanceof HTMLElement) {
          if (node.tagName === "TEXTAREA" && canScrollSelf(node)) return;
          if (node !== scrollEl && canScrollSelf(node)) return;
        }
        node = node.parentElement;
      }

      if (!column.contains(target)) return;
      if (applyWheelDelta(e.deltaY)) e.preventDefault();
    };

    column.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      detach();
      column.removeEventListener("wheel", onWheel);
    };
  }, [cancelFollow]);

  useEffect(() => {
    const runs = normalizeConversationState(conversation).runs;
    const grew = runs.length > runCountRef.current;
    runCountRef.current = runs.length;
    if (grew) {
      // Take the viewport for a turn that just appeared only when the reader is already at the
      // newest part of the transcript. A long session materializes older turns while it is being
      // read back, and re-arming on each of those dragged a reader who had scrolled up to the last
      // turn again.
      const node = scrollRef.current;
      const atNewest =
        !node || node.scrollHeight - node.scrollTop - node.clientHeight <= STICK_TO_BOTTOM_PX;
      if (atNewest) {
        stickToBottom.current = true;
        userPulledAway.current = false;
      }
    }
    const el = scrollRef.current;
    if (!el || !stickToBottom.current || userPulledAway.current) return;
    // Never chase a transcript that still has host rows on the way. A replayed turn arrives as
    // batches of thousands of rows and every one of them resizes the pane, so following the commits
    // is precisely the "transcript scrolling itself to the bottom" the reader must not see. The pin
    // (ResizeObserver, below) is what holds the pane at the newest turn while they land.
    if (hasPendingHistory(conversation, deferred)) return;
    cancelFollow();
    followFrame.current = requestAnimationFrame(() => {
      followFrame.current = 0;
      const node = scrollRef.current;
      if (!node || !stickToBottom.current || userPulledAway.current || isSelectionHeld()) return;
      if (!wasAtBottomBefore(node)) {
        stickToBottom.current = false;
        return;
      }
      const max = node.scrollHeight - node.clientHeight;
      if (max - node.scrollTop > 1) node.scrollTop = max;
    });
    return cancelFollow;
  }, [conversation, deferred, cancelFollow, wasAtBottomBefore]);

  /**
   * Another session was opened: land on its newest turn instead of whatever offset the reused
   * scroll node still holds.
   *
   * A session is held still until the stored history of its turns has arrived, so the user sees
   * the newest turn rather than a viewport walking down the transcript batch by batch. A turn that
   * is still executing carries stored rows of its own and is part of that history; only the output
   * produced *after* the session opened is followed live.
   */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    cancelFollow();
    anchor.current = null;
    if (!el) return;
    runCountRef.current = normalizeConversationState(conversationRef.current).runs.length;
    stickToBottom.current = true;
    userPulledAway.current = false;
    // One write, before the browser paints this session. A paint-time write would show the previous
    // session's offset for a frame and then jump to the bottom — the "someone pressed jump-to-bottom
    // for me" open. Everything this session lands afterwards is absorbed without moving the reader:
    // rows *below* the viewport by the follow path, rows *above* it by the anchor.
    const max = el.scrollHeight - el.clientHeight;
    if (max > 0) el.scrollTop = max;
  }, [sessionKey, cancelFollow]);

  useEffect(() => {
    const runId = focusRunId?.trim();
    if (!runId) return;
    const el = scrollRef.current?.querySelector(`[data-run-id="${CSS.escape(runId)}"]`);
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: "nearest", behavior: "auto" });
    }
  }, [focusRunId]);

  /**
   * Opening a session: the pane stays unpainted until it has landed at the bottom, so the reader
   * never watches the transcript fill up and drift down — the same reason the turn rail waits (both
   * read `useHistoryLanding`). Visibility, not `display`: a hidden pane keeps its layout, so the pin
   * above still measures real content and can land; `display: none` would zero the scroll height and
   * nothing could ever land.
   */
  const landing = useHistoryLanding(conversation, scrollRef, sessionKey, deferred);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.style.visibility = landing ? "hidden" : "";
    return () => {
      el.style.visibility = "";
    };
  }, [landing]);

  /** Lazy-history boundary observer state; rebuilt only when the sentinel element changes. */
  const boundarySentinel = useRef<Element | null>(null);
  const boundaryObserver = useRef<IntersectionObserver | null>(null);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const previousTop = lastScrollTop.current;
    const top = el.scrollTop;
    lastScrollTop.current = top;
    const previousScrollHeight = lastScrollHeight.current;
    const previousClientHeight = lastClientHeight.current;
    lastScrollHeight.current = el.scrollHeight;
    lastClientHeight.current = el.clientHeight;
    /**
     * 滚动期间给 `<html>` 挂个标记，皮肤可以据此把常驻动画按住（清色玻璃的焦散层是 82s 的
     * 无限循环：背景一直在动，如果它又恰好衬在带 `backdrop-filter` 的卡片后面，每个滚动帧都要
     * 重新采样一整屏正在变的背景 —— 上滑扫过一屏卡片时那阵闪就是这么来的）。标记随滚动续期，
     * 停下 180ms 后拿掉，动画本身几乎看不出中断。
     */
    const rootEl = document.documentElement;
    if (rootEl.dataset.scrollActive !== "1") rootEl.dataset.scrollActive = "1";
    if (scrollActiveTimer.current !== null) window.clearTimeout(scrollActiveTimer.current);
    scrollActiveTimer.current = window.setTimeout(() => {
      scrollActiveTimer.current = null;
      delete rootEl.dataset.scrollActive;
    }, 180);
    // A scroll event carries no author, so the gesture timestamps are what separate the reader's
    // scrolling from ours: wheel / scrollbar drag / touch / keyboard each leave one behind. An
    // upward movement counts as the reader's **only when the gesture itself points up** — a wheel
    // downward (the reader chasing the bottom of a running turn) plus an upward move is the
    // browser compensating for content that shrank above the viewport, and disarming on it is
    // what killed the follow mid-chase (see `USER_INPUT_WINDOW_MS` note).
    const now = performance.now();
    const fromUser = now - lastUserInputAt.current < USER_INPUT_WINDOW_MS;
    const movedUp = top < previousTop - 1;
    /**
     * 上移却没有留下任何手势，滚动区几何也没动静。内置 HTML 预览（iframe）上的滚轮就是这种：
     * `wheel` 不跨文档冒泡，这里收不到，滚动链却照样把滚动区推上去。把它留给「陌生滚动」的
     * 后果是跟随底部还 armed，下一帧高度回授或流式输出就把读者拉回最后一条 —— 观感正是
     * 「鼠标往上一滚到内置 HTML 区域，页面自己滑到底」。
     *
     * 内容驱动的连带上移一定改动 scrollHeight 或 clientHeight（本轮补白归零、窗口改高、图片
     * 解码撑开），所以几何未变的上移只能是读者。
     */
    const silentUpward =
      movedUp &&
      previousScrollHeight !== 0 &&
      el.scrollHeight === previousScrollHeight &&
      el.clientHeight === previousClientHeight;
    if (movedUp && (silentUpward || fromUser)) {
      const chasingDown = now - lastWheelDownAt.current < USER_INPUT_WINDOW_MS;
      const hardGesture = now - lastHardGestureAt.current < USER_INPUT_WINDOW_MS;
      if (silentUpward || !chasingDown || hardGesture) {
        userPulledAway.current = true;
        stickToBottom.current = false;
        cancelFollow();
      }
    }
    // Position-driven, not gesture-driven: ask for older turns whenever the *boundary* (the
    // sentinel marking "deferred turns start above here") is inside the prefetch band. Watching
    // only the scroll offset missed two paths — a jump from the turn navigation lands
    // mid-transcript, and a slice landing above the viewport pushes the boundary out of the band.
    //
    // 但必须**由读者驱动**（真实手势，或已处于“读者上滚”状态）。无条件触发会把懒加载变成永动泵：
    // 全链超出帧行预算的会话，每次回放 2 轮就有更老的 2 轮被预算挤出帧、重新登记为待补 —— 边界
    // 哨兵永远悬在视口上方，观察器每 400ms 再拉 2 轮，整条历史被后台静默回放完（CPU 打满、
    // runEvent 刷屏），而读者只是停在底部看最新一轮。
    const viewport = scrollRef.current;
    const boundary = viewport?.querySelector("[data-history-boundary]");
    const boundaryInBand =
      viewport instanceof HTMLElement &&
      boundary instanceof HTMLElement &&
      boundary.getBoundingClientRect().top - viewport.getBoundingClientRect().top <= NEAR_TOP_PX;
    if ((fromUser || userPulledAway.current) && (top <= NEAR_TOP_PX || boundaryInBand)) {
      onReachTopRef.current?.();
    }
    const distance = el.scrollHeight - top - el.clientHeight;
    if (distance <= 2) {
      userPulledAway.current = false;
      stickToBottom.current = true;
      return;
    }
    if (userPulledAway.current) {
      // 读者正在向下追底、且已经进到贴底阈值带内：视为回到跟随（与 FAB 的 48px 门槛一致）。
      // 只靠「贴满到底」这一个恢复点的话，流式会话里最后一段滚动的落点常常差十几像素 ——
      // 事件停在距离 5 的位置，下一批输出就把底部甩出视口，看起来就是「滚到底也不跟」。
      const chasingDown = now - lastWheelDownAt.current < USER_INPUT_WINDOW_MS;
      if (chasingDown && distance < STICK_TO_BOTTOM_PX) {
        userPulledAway.current = false;
        stickToBottom.current = true;
      } else {
        stickToBottom.current = false;
      }
    } else if (fromUser) {
      // Only a gesture may move the threshold. The distance read after one of our own pin writes is
      // taken once the transcript has already grown, so trusting it would count our write as a scroll
      // away from the bottom.
      stickToBottom.current = distance < STICK_TO_BOTTOM_PX;
    }
    // Their position is now the thing to preserve: record what they are looking at so the next
    // commit that lands content above it can put it back where it was.
    //
    // 这里**不能**像以前那样在 `userPulledAway` 分支上提前 return：锚点会停在上一秒的 y 上，
    // 而下一个提交的 `drift` 是「读者自己滚的那一段 + 上面插进来的高度」——写回 scrollTop 时
    // 把读者自己的上滚一起抵掉。表现就是「往上滚的时候，上面的内容一加载出来，位置被拽回去」。
    // 拉着上滚期间只有提交会重记锚点，而懒加载的提交间隔是 0.7s 级，这段误差足够看得见。
    anchor.current = stickToBottom.current ? null : readVisibleRow(el);
  }, [cancelFollow]);

  /**
   * Land the chosen turn's top and keep it there. A rail click is the reader picking a position, so
   * the follow is disarmed *before* the scroll and stays disarmed until they come back to the
   * bottom: otherwise the next commit re-pins the pane and the jump looks like it bounced away.
   */
  const jumpToRun = useCallback(
    (runId: string): boolean => {
      const root = scrollRef.current;
      if (!root) return false;
      const el = root.querySelector(`[data-run-id="${CSS.escape(runId)}"]`);
      if (!(el instanceof HTMLElement)) return false;
      userPulledAway.current = true;
      stickToBottom.current = false;
      cancelFollow();
      anchor.current = null;
      el.scrollIntoView({ block: "start", behavior: "auto" });
      return true;
    },
    [cancelFollow],
  );

  /**
   * Boundary sentinel observer.
   *
   * `onScroll` only fires for scrolling, so a one-shot jump from the turn navigation — or a slice
   * landing above the viewport — can leave the boundary inside the prefetch band with nobody to
   * ask for the next slice. Observing the sentinel covers every route to the boundary; the scroll
   * handler above stays as the cheap path that also works when the observer is unavailable.
   *
   * Re-observed only when the sentinel element itself changes: the timeline re-renders on every
   * batch, and building an observer per commit would be pure churn.
   */
  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = root?.querySelector("[data-history-boundary]") ?? null;
    if (sentinel === boundarySentinel.current && boundaryObserver.current !== null) return;
    boundaryObserver.current?.disconnect();
    boundaryObserver.current = null;
    boundarySentinel.current = sentinel;
    if (!root || !sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        // 与 onScroll 同一门：哨兵进入预取带本身不是请求补历史的理由 —— 全链超预算的会话里它
        // 永远在视口上方，无门观察器会把整条历史在后台静默回放完。只在读者已经上滚（真实手势
        // 或跳转落位）后才认。
        if (userPulledAway.current && entries.some((entry) => entry.isIntersecting)) {
          onReachTopRef.current?.();
        }
      },
      { root, rootMargin: `${NEAR_TOP_PX}px 0px 0px 0px` },
    );
    observer.observe(sentinel);
    boundaryObserver.current = observer;
  });

  useEffect(() => () => boundaryObserver.current?.disconnect(), []);

  return { scrollRef, onScroll, pinToBottom, jumpToRun };
}

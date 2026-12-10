// 回放批次的出站节奏：按住逐条 `runEvent`，批次结束时把**每一行**交回调用方回灌。
//
// 与 Agent 主窗口同一套计时语义（`apps/laji-agent/src/main/run-event-post-buffer.ts` 的
// `holdReplay`）：渲染端的 `runEvent` 归并是幂等的，但「逐条发 + 每帧重排」才是打开长会话
// 掉帧的来源——25 轮 / 18 万事件的回放，即使按 1–8k 行分帧，最坏帧仍在 1.2–1.8 s。
//
// 出站帧也与桌面同义：`replayBatchHolds` 按住期间不外发，落定后以**一帧**交付
// （`run-event-post-buffer.ts:201` 的 `runEventBatch`，即 `timeline.postFocused()` 那次定点
// 投递）。这里由调用方 `flushHeldRunEvents` 经 `batchHeldEvents` 逐轮合成一帧。
//
// **按住期间行必须被交回，不能丢弃**：快照虽然已带 `sessionView`（VS Code 宿主与桌面同一份
// 契约，见 `session-view-frame.ts`），但渲染端对同一会话的合并仍会参考已有行/水位，丢了行的
// 批次没人补。因此这里改成缓冲 + 回灌：
//   ① 每行原样进缓冲（`noteHeld(runId, item)`），释放时经 `onFlush` 按序交回；
//   ② 长回放不把内存押在队列上：`pending()` / `drain()` 交给调用方在超过上限时先交一批。
//
// 两条边界：
// ① 计时器兜底：订阅因断线重连 / 取消 / 未终态而没走到结束时也必须释放，否则之后的实时行
//    永远不会出现。定时器只在批次开始时重置，重复调用不会提前释放。
// ② `dirty` 记忆：按住期间一条行都没压下就不必多发一份快照。

import type { RunEvent } from "../shared/events";

/** 一次回放批次最多按住多久；到点即使订阅没结束也释放（实时行优先）。 */
export const DEFAULT_REPLAY_HOLD_MS = 4_000;

/** 被按住的一条行：`runId` 决定归入哪一帧，`event` 保持原序。 */
export interface HeldRunEvent {
  runId: string;
  event: RunEvent;
}

/**
 * 把一批被按住的行按**轮**合成出站帧（同轮事件合一条 `runEventBatch`）。
 *
 * 与桌面 `run-event-post-buffer.ts` 的 `{ type: "runEventBatch", runId, events }` 同形，
 * 语义等价于逐条 `runEvent`（渲染端 `state.ts` 的 `case "runEventBatch"` 就是这么实现的）。
 * 轮次按首次出现顺序输出，轮内严格保持原序。
 */
export function batchHeldEvents(
  items: readonly HeldRunEvent[],
): { runId: string; events: RunEvent[] }[] {
  const byRun = new Map<string, RunEvent[]>();
  for (const item of items) {
    const bucket = byRun.get(item.runId);
    if (bucket) bucket.push(item.event);
    else byRun.set(item.runId, [item.event]);
  }
  return [...byRun].map(([runId, events]) => ({ runId, events }));
}

export interface ReplayPostHoldOptions<T = unknown> {
  /** 释放回调；`dirty` = 按住期间确实有行被压下（需要补一份快照）。 */
  onRelease(dirty: boolean): void;
  /** 被压下的行（按序）；调用方**必须**回灌，不得丢弃。空缓冲不回调。 */
  onFlush?(items: readonly T[]): void;
  maxHoldMs?: number;
  /** 便于测试注入；默认 `setTimeout` / `clearTimeout`。 */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class ReplayPostHold<T = unknown> {
  /** 被按住的 run；`null` = 没有批次在跑（不投入任何额外判断）。 */
  private held: Set<string> | null = null;
  /**
   * 滑动续期标记：至少一个被按住的 run 走「活动续期」而不是固定 4s。
   *
   * 懒加载回放的是**已结束的终态轮**（非终态轮全在 immediate 里），回放是纯历史、有限量，
   * 但超长轮 4s 根本放不完 —— 定时器一到就 release，剩下几万条事件全部逐条 `runEvent`
   * 外发（实测一条 76k 事件的轮：hold 4s 后洪水 76,301 条逐条消息，webview CPU/内存爆涨
   * 直到崩溃）。滑动模式下 `noteHeld` 每次都续期，事件还在流就一直按住，按 1500 行一批
   * 分帧外发，流结束（`finish`）才整批释放。
   */
  private sliding = false;
  private dirty = false;
  private buffer: T[] = [];
  private timer: unknown = null;
  private readonly maxHoldMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly opts: ReplayPostHoldOptions<T>) {
    this.maxHoldMs = opts.maxHoldMs ?? DEFAULT_REPLAY_HOLD_MS;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  get active(): boolean {
    return this.held !== null;
  }

  holds(runId: string): boolean {
    return this.held?.has(runId) === true;
  }

  /** 开始（或延长）一个回放批次；空列表是 no-op。`sliding`：事件到达即续期（见类注释）。 */
  hold(runIds: readonly string[], sliding = false): void {
    if (runIds.length === 0) return;
    this.held ??= new Set<string>();
    for (const id of runIds) this.held.add(id);
    if (sliding) this.sliding = true;
    this.armTimer();
  }

  /**
   * 记一条到达的行；返回 `true` = 已按住（调用方不要再逐条发）。
   * 未被按住的 run 走原路径，一个判断就返回。
   */
  noteHeld(runId: string, item?: T): boolean {
    if (!this.holds(runId)) return false;
    this.dirty = true;
    if (item !== undefined) this.buffer.push(item);
    if (this.sliding) this.armTimer();
    return true;
  }

  /** 缓冲里有几行；调用方用它决定要不要先交一批（长回放不能把内存押在队列上）。 */
  pending(): number {
    return this.buffer.length;
  }

  /** 取走当前缓冲（按序，取走即清空）；不改变按住状态。 */
  drain(): T[] {
    return this.buffer.splice(0, this.buffer.length);
  }

  /** 某个被按住的 run 结束了；最后一个结束就释放整批。 */
  finish(runId: string): void {
    if (!this.held?.delete(runId)) return;
    if (this.held.size > 0) return;
    this.release();
  }

  /**
   * 释放（幂等）；`dirty` 时才回调，避免为一批空行多发一份快照。
   * 顺序固定：**先回灌行，再报 `dirty`**——快照在不可信合并下会参考已有的行/水位。
   */
  release(): void {
    if (this.held === null) return;
    this.held = null;
    this.sliding = false;
    this.disarmTimer();
    const dirty = this.dirty;
    this.dirty = false;
    const items = this.drain();
    if (items.length > 0) this.opts.onFlush?.(items);
    if (dirty) this.opts.onRelease(true);
  }

  /** 面板销毁：缓冲丢弃（宿主已不在），不再回调。 */
  dispose(): void {
    this.held = null;
    this.dirty = false;
    this.buffer = [];
    this.disarmTimer();
  }

  private armTimer(): void {
    if (this.maxHoldMs <= 0) return;
    this.disarmTimer();
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.release();
    }, this.maxHoldMs);
  }

  private disarmTimer(): void {
    if (this.timer === null) return;
    const handle = this.timer;
    this.timer = null;
    this.clearTimer(handle);
  }
}

// 「这一帧会话」的原子声明（`DesktopSessionView`，契约见
// `packages/laji-client-core/src/shared/messages.ts:248`）。
//
// 桌面宿主把同一件事收在生产侧的构造函数里（`apps/laji-agent/src/main/timeline/contract.ts` 的
// `draftFrame` / `loadingFrame` / `readyFrame`）：`ready` 只在根行确实随帧下发时成立，否则自动
// 降级成 `loading`。这里做同一件事，判据换成 VS Code 宿主掌握的事实 —— 行是否已经落地。
//
// 不能放宽的原因：渲染端看到 `sessionView` 就把整帧当原子帧采纳
// （`packages/laji-ui/src/state.ts` 的 `trusted: msg.sessionView !== undefined`）。把「可信但
// 内容不全」的帧发出去，等于用一个空时间线换掉渲染端缓存里已经有的行 —— 会话内容丢失。

import type { DesktopSessionView } from "@laji/client-core/shared/messages";
import type { ConversationState } from "@laji/client-core/shared/model";
import { isTerminalStatus } from "../shared/events";
import { normalizeConversationState } from "../shared/reducer";

export interface SessionViewOptions {
  /** 回放批次还按着行（`ReplayPostHold.active`）：历史尚未交付，不能声明 `ready`。 */
  replayInFlight?: boolean;
}

/**
 * 这一帧的会话视图。`phase` 只由「行是否到位」决定：
 *
 *   * 没有任何行 → `draft`（与 `EMPTY_SESSION_VIEW` 同形；宿主没有 draft id 可报）；
 *   * 有终态轮次仍为零行零水位，或回放批次在飞 → `loading`；
 *   * 其余 → `ready`（每一轮要么已落地，要么本来就是 live）。
 *
 * `origin` 与桌面 `readyFrame` 同义：有回放出来的行就是 `daemon`，全由本宿主创建才是 `live`。
 */
export function sessionViewForConversation(
  conversation: ConversationState,
  opts: SessionViewOptions = {},
): DesktopSessionView {
  const runs = normalizeConversationState(conversation).runs;
  const runIds = runs.map((r) => r.runId);
  const root = runs[0];
  if (!root) {
    return {
      phase: "draft",
      sessionRootRunId: null,
      draftId: null,
      title: null,
      runIds,
      error: null,
      origin: "live",
    };
  }
  // 「内容还没到位」= `@laji/ui` 的 `isRunAwaitingHistory` 同一判据（终态 + 零行 + 零水位）。
  // 宿主是 main 进程、不依赖渲染包，所以是等价实现而不是 import。
  const awaiting = runs.some(
    (r) => isTerminalStatus(r.status) && r.lastSeq === 0 && r.items.length === 0,
  );
  return {
    phase: awaiting || opts.replayInFlight === true ? "loading" : "ready",
    // 链按 root → 最新播种，第一行即本面板的会话根。
    sessionRootRunId: root.runId,
    draftId: null,
    title: root.prompt ?? null,
    runIds,
    error: null,
    origin: runs.some((r) => r.replay) ? "daemon" : "live",
  };
}

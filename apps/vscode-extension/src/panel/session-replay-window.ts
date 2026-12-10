// 打开会话时「立即回放哪几轮」的判定。
//
// 与回放/流本身分开（同 `useRunMountWindow` 的 `computeMountedRunIds`）：输入只有链上的摘要与两个
// 开关，判定是纯函数，才好在没有 daemon、没有 VS Code 的测试里钉住。
//
// 与 `packages/laji-ui/src/hooks/useRunMountWindow.ts` 的 `computeMountedRunIds` **不能合并**，
// 两者判的不是同一件事：那边是渲染端的**挂载窗口**（输入是实测视口 + 每行 `getBoundingClientRect`
// 与 `lookaheadPx`，决定 DOM 里留哪几行）；这里是宿主的**取数策略**（输入是 daemon 的
// `RunSummaryProto` 链与用户设置，决定现在向 daemon 订哪几轮的事件）。宿主侧没有 DOM、没有测量，
// 且必须在渲染端存在之前就得出结论，所以只能分叉；对齐的是「最新的已结束轮 + 未结束轮」这个
// 窗口形状，而不是同一个函数。

import { isTerminalStatus, runStatusFromProto } from "../shared/events";
import type { RunSummaryProto } from "../shared/protocol";

export interface ReplayWindowOptions {
  /** 懒加载历史（Agent 设置 → 对话 → 显示）。关掉时整条链一次全放，等于加懒加载之前的行为。 */
  lazy: boolean;
  /** 立即回放的**最新已结束**轮数（调用方负责钳到 1..8）。 */
  immediateTurns: number;
}

/**
 * 立即回放的轮次 id，顺序为链序（先未结束的，再最新几轮已结束的）。
 *
 * 未结束的轮次一律立即回放：总线事件没有订阅者就丢，延迟它们等于丢事件。其余由调用方登记为
 * 延迟轮次（`historyDeferred`），等渲染端滚到骨架行或点轮次导航条时再补。
 */
export function immediateReplayRunIds(
  chain: readonly RunSummaryProto[],
  options: ReplayWindowOptions,
): string[] {
  const all = chain.map((s) => s.run_id);
  if (!options.lazy) return all;
  const live = chain
    .filter((s) => !isTerminalStatus(runStatusFromProto(s.status)))
    .map((s) => s.run_id);
  const liveSet = new Set(live);
  const finished = all.filter((id) => !liveSet.has(id));
  const tail = finished.slice(-Math.max(1, Math.trunc(options.immediateTurns)));
  return [...live, ...tail];
}

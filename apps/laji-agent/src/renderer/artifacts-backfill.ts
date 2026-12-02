import { isRunAwaitingHistory } from "@laji/ui/history-arrival";
import type { RunView } from "@laji/client-core/shared/model";

/**
 * 还没把行要回来的终态轮次。
 *
 * 判据不在这里另写一遍：`isRunAwaitingHistory` 就是「这一轮内容还没到位」的唯一定义
 * （见 `packages/laji-ui/src/history-arrival.ts` 文件头）。帧字节预算、懒加载推迟、
 * `runPrepareReplay` 都会把终态轮次清成 `items: [], lastSeq: 0`。
 *
 * 这些轮次在产物账本里静默贡献 0 个产物 —— 面板「全部会话」的数字于是比真实产物少，
 * 而且随着滚动、窗口尺寸这些会改变帧预算的动作一起忽大忽小。补齐前先要知道「谁还欠着」。
 */
export function pendingReplayRunIds(runs: readonly RunView[]): string[] {
  return runs
    .filter((run) => run.runId !== "" && isRunAwaitingHistory(run))
    .map((run) => run.runId);
}

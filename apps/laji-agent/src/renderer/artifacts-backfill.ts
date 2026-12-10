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

/**
 * 会话里提过、但 `runs` 里根本没有这一行的子智能体。
 *
 * 子智能体的 run 是自己的 runId，历史会话只播种了对话轮次——子 run 不在列表里，
 * `pendingReplayRunIds` 就看不见它们，面板于是永远拿不到子智能体写的那些文件。
 * 这里从父 run 的 `subagent` 行里把 id 挖出来，交给回填去要。
 */
export function missingSubagentRunIds(runs: readonly RunView[]): string[] {
  const known = new Set(runs.map((run) => run.runId));
  const out: string[] = [];
  for (const run of runs) {
    for (const item of run.items) {
      if (item.kind !== "subagent") continue;
      const childRunId = item.childRunId?.trim();
      if (!childRunId || known.has(childRunId) || out.includes(childRunId)) continue;
      out.push(childRunId);
    }
  }
  return out;
}

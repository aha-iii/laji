// 「这一轮的历史还在路上吗？」—— 跟随置底与懒加载触发必须共用同一个定义。
//
// 主机播种的轮次在没有行的时候是 `lastSeq === 0 && items.length === 0`，而这个状态有两种截然
// 不同的含义，只有主机能区分：
//
//   * 列在 `historyDeferred` 里 —— 懒加载下**还没请求**，它不该被等待；
//   * 不在表里 —— 行**正在路上**，此时跟随置底会让视口追着批次一路往下跑。
//
// 把前者当「在路上」，页面就永远在等一份没人请求过的历史；把后者当「还没要」，就会退回逐批追底
// 的抖动。所以判据集中在这里，而不是散在各个 hook 里各写一遍。
//
// ⚠️ 「内容还没到位」**不能**用 `RunView.replay` 表达。`replay` 是**来源**标记（历史回放 vs 本
// 面板创建），一轮在本面板里跑完（live → terminal）之后它**永远是 `false`**，没有任何路径会把它
// 翻回来。而懒加载推迟、帧字节预算（`fitRunsToByteBudget`）、`runPrepareReplay` 都会把终态轮次
// 清成 `items: [], lastSeq: 0`。两者相撞就出现第三态 ——「终态 + 无行 + 非 replay」—— 它既不满足
// 「待加载历史」（不给占位）、又没有行（没有内容），整轮在时间线上消失，只剩正在跑的那一行。
// 这正是「打开一个正在运行的会话，历史整块空白」的成因。

import { isTerminalStatus } from "@laji/client-core/shared/events";
import type { ConversationState, RunView } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

/** 主机推迟、尚未请求回放的轮次。空集与 `undefined` 等价。 */
export type DeferredRunIds = ReadonlySet<string>;

const NONE: DeferredRunIds = new Set<string>();

/**
 * 一轮的**内容还没到位**：终态、没有任何行、也没有推进过的水位。
 *
 * 这是「内容缺失」的唯一定义，同时覆盖三种来源 ——
 *   * 骨架播种（主机只给了每轮一条 `runCreated`，行等回放）；
 *   * 帧字节预算 / 缓存预算清空的轮次；
 *   * `runPrepareReplay` 主动丢弃本地投影、等待重放。
 *
 * 判据刻意不看 `replay`（见文件头）：来源不影响「这一轮现在该不该有内容」。
 */
export function isRunAwaitingHistory(run: RunView): boolean {
  return isTerminalStatus(run.status) && run.lastSeq === 0 && run.items.length === 0;
}

/**
 * 已播种但行还没到位的**终态**轮次。
 *
 * 普通跟随路径用它：历史批次还在路上时不要追底。已推迟的轮次不算「在路上」—— 没人请求过的
 * 历史不该被等待。
 */
export function hasPendingHistory(
  conversation: ConversationState,
  deferred: DeferredRunIds = NONE,
): boolean {
  return normalizeConversationState(conversation).runs.some(
    (run) => isRunAwaitingHistory(run) && !deferred.has(run.runId),
  );
}

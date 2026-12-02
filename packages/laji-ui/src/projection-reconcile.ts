// 投影对账（projection reconcile）：把「客户端只持连续前缀」这条契约变成可判定的函数。
//
// 背景：渲染器的会话状态是**投影**，不是真相。真相是 daemon 事件日志。投影层唯一
// 能自证的东西是「我收到了哪些序号」——它永远无法自证「我没漏」。所以在每一跳补齐
// 两件事：**水位**（我到了哪）+ **空洞检测**（中间断没断）。两者一旦触发，唯一合法
// 动作都是回真相源重取，而不是继续往前渲染。
//
// 这与 K8s informer 的 relist、Kafka consumer offset、CDP 的 `resume` 是同一种契约：
// 增量传输系统必须假设增量会丢，且必须能廉价地重建。

import type { ProjectionWatermark } from "@laji/client-core/shared/messages";
import type { ConversationState } from "@laji/client-core/shared/model";
import { normalizeConversationState } from "@laji/client-core/shared/reducer";

/** 一个待补的差额：从 `fromSeq` 之后开始重放。 */
export interface ReplayRequest {
  runId: string;
  fromSeq: number;
}

/**
 * 比对本地投影水位与主机下发的权威水位，列出需要补差的 run。
 *
 * 三条判定，缺一不可：
 *
 * - **本地没有这个 run → 不请求。** 它要么还没被快照（`init` / restore）送到，要么不属于
 *   本会话。两种情况都归快照路径管；在这里请求重放只会和 restore 撞成一次重复的全量回放。
 * - **本地落后（`local < maxSeq`）→ 从 `local` 续。** 补差额而非重放全量：`local` 之前
 *   的内容已经应用过，重发只会被幂等吸收，白占带宽。
 * - **本地持平或超前 → 不动。** 超前只可能是主机投影暂时落后（对账快照比事件更早发出），
 *   下一次对账自然收敛，没必要做任何事。
 */
export function planReplayRequests(
  conversation: ConversationState,
  authority: readonly ProjectionWatermark[],
): ReplayRequest[] {
  const runs = normalizeConversationState(conversation).runs;
  const local = new Map<string, number>();
  for (const run of runs) local.set(run.runId, run.lastSeq);
  const out: ReplayRequest[] = [];
  for (const w of authority) {
    if (!Number.isFinite(w.maxSeq) || w.maxSeq <= 0) continue;
    const have = local.get(w.runId);
    if (have === undefined) continue;
    if (have < w.maxSeq) out.push({ runId: w.runId, fromSeq: have });
  }
  return out;
}

/**
 * 空洞检测：刚到的帧是否与本地水位之间断了号。
 *
 * `incomingSeq <= 0` 表示该帧不带序号（渲染器本地合成的事件），不参与判定。
 * `localLastSeq === 0` 表示本地还没任何帧，也就无从谈起「中间断了」——这一帧本身就是开头。
 */
export function detectProjectionGap(localLastSeq: number, incomingSeq: number): boolean {
  if (incomingSeq <= 0 || localLastSeq <= 0) return false;
  return incomingSeq > localLastSeq + 1;
}

/**
 * 维护每个 run 的水位并判定是否需要重放。
 *
 * 之所以单独持一份轻量水位、而不是每帧去读 React state：state 的更新是异步提交的，
 * 连续到达的两个批次会读到同一个旧水位，把「正常连号」误判成空洞。这份水位在这里
 * 随帧**同步**推进，只用于判定，不参与渲染。
 */
export class ProjectionWatermarks {
  private readonly seqs = new Map<string, number>();

  /** 用快照（`init` / restore / runCreated）重置水位——它是权威的开头。 */
  seed(runs: readonly { runId: string; lastSeq: number }[]): void {
    this.seqs.clear();
    for (const run of runs) this.seqs.set(run.runId, run.lastSeq);
  }

  get(runId: string): number {
    return this.seqs.get(runId) ?? 0;
  }

  /**
   * 记录一批帧并返回是否需要重放。
   *
   * **有空洞时水位不动。** 这条是必须的：异常的那一批会被调用方整体丢弃（不进 reducer），
   * 若这里仍把水位推到断点之后，水位就领先于投影 —— 而水位领先正是「缺口永久隐身」的成因：
   * 补齐后的帧全落在水位之下被当作重复帧丢掉，投影再也等不到那一段。
   * 所以水位在这里的语义被严格限定为「已连续应用的前缀上界」，与 `RunView.lastSeq` 同义。
   *
   * 只给「断号」这一个信号：本地没有这个 run 时不报（那是快照路径的事），
   * 重复帧也不算（幂等，交给 reducer 吸收）。
   */
  observe(runId: string, seqs: readonly number[]): ReplayRequest | null {
    const prev = this.seqs.get(runId) ?? 0;
    let contiguous = prev;
    let gap = false;
    for (const seq of seqs) {
      if (seq <= 0) continue;
      if (seq <= contiguous) continue; // 重复帧：幂等，水位不动
      // prev === 0 表示本地还没有这个 run 的任何帧，这一批就是开头，谈不上「中间断了」。
      if (prev > 0 && seq > contiguous + 1) {
        gap = true;
        break;
      }
      contiguous = seq;
    }
    if (gap) return { runId, fromSeq: prev };
    if (contiguous !== prev) this.seqs.set(runId, contiguous);
    return null;
  }
}

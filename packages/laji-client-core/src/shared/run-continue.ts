import type { FileChange } from "./events";
import { accumulateFileChanges, rollupRunChanges } from "./file-changes";
import type { RunItem, RunView } from "./model";
import { isImagePath } from "./prompt";
import { isSubagentHandoffPrompt } from "./subagent-spawn";

/** Why the user can explicitly resume this turn (Continue Working). */
/**
 * Why a turn can be picked up again. `cancelled` is **not** resumable — it only marks the
 * terminal「任务已取消」行, so the timeline says how the turn ended instead of going silent.
 */
export type RunContinueReason = "budget" | "stream_interrupted" | "user_stopped" | "cancelled";

export function budgetLimitItem(run: RunView): Extract<RunItem, { kind: "budgetLimit" }> | undefined {
  return run.items.find((i): i is Extract<RunItem, { kind: "budgetLimit" }> => i.kind === "budgetLimit");
}

/** Budget pause: run completed after `BudgetLimitReached`. */
export function isBudgetPausedRun(run: RunView): boolean {
  return run.status === "completed" && budgetLimitItem(run) !== undefined;
}

/**
 * Client lost the event stream before the daemon reached a terminal status.
 * The engine may still be executing; the user must resubscribe via StreamRun replay.
 *
 * `replay` 行不算：那个动作是「重连引擎」，只对还活着的会话有意义；一条存下来的 streamError
 * 是历史记录，再给一个「继续工作」只会跳去重连一个已经终结的 run。
 */
export function isStreamInterruptedRun(run: RunView): boolean {
  if (run.replay) return false;
  return run.status === "failed" && run.streamError !== null && run.streamError.trim() !== "";
}

/**
 * daemon 重启把这条 run 判死的（`error.code = "daemon_restarted"`）。
 *
 * 它不是任务失败：run 停在半途，daemon 那边也没有在跑的东西。按失败红字呈现会把
 * 「我只是关了下窗口」读成故障（见 `docs/会话卡住诊断-run中断与daemon噪音.md` §3）。
 * 归到 `stream_interrupted`，复用既有的暂停行与「继续」。
 *
 * 不排 `replay`：重开历史时这仍是「这一轮被中断了」的属性，而且「继续」对它依旧可用
 * （走新开一个续跑 turn，不是续流）。
 */
const DAEMON_RESTARTED_CODE = "daemon_restarted";
const DAEMON_RESTARTED_TEXT = "daemon exited while this run was in progress";

/**
 * 一条 daemon 重启的收尾记录，不管它从哪个口子进来（run 级 error、streamError、流里的
error item）。
 */
export function isDaemonRestartedFailure(
  code: string | null | undefined,
  message: string | null | undefined,
): boolean {
  if (code === DAEMON_RESTARTED_CODE) return true;
  return (message ?? "").toLowerCase().includes(DAEMON_RESTARTED_TEXT);
}

export function isDaemonRestartedRun(run: RunView): boolean {
  if (run.status !== "failed") return false;
  // 有些路径只把这条文案落到 `streamError`（daemon 退出时客户端抄下的是它的收尾 error），
  // `run.error.code` 并不存在 —— 靠原文认，否则同一个中断会一会儿有暂停行一会儿没有。
  return isDaemonRestartedFailure(run.error?.code, run.error?.message) || isDaemonRestartedFailure(null, run.streamError);
}

/**
 * 可恢复的瞬态/网络/上游故障（建连断网、超时、流中途被掐、429 限流、5xx 网关错误）：
 * 这类失败不是配置或请求体错误，网络/上游恢复后可以直接沿用已落库的工具输出和 Todos 续跑。
 */
export function isRecoverableFailure(
  code: string | null | undefined,
  message: string | null | undefined,
): boolean {
  const lower = `${code ?? ""} ${message ?? ""}`.toLowerCase();
  if (!lower.trim()) return false;
  // 鉴权/配置/请求体类硬错不给续跑条（点继续只会原样再挂）。
  if (
    lower.includes("unauthorized") ||
    lower.includes("401") ||
    lower.includes("invalid api key") ||
    lower.includes("no api key") ||
    lower.includes("authentication") ||
    lower.includes("model_not_found") ||
    lower.includes("invalid model") ||
    lower.includes("decommissioned") ||
    lower.includes("bad request") ||
    lower.includes("http 400")
  ) {
    return false;
  }
  return (
    lower.includes("transport:") ||
    lower.includes("stream_cut") ||
    lower.includes("stream cut") ||
    lower.includes("rst_stream") ||
    lower.includes("call ended without grpc status") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("connection reset") ||
    lower.includes("connection refused") ||
    lower.includes("connection closed") ||
    lower.includes("econnreset") ||
    lower.includes("econnrefused") ||
    lower.includes("broken pipe") ||
    lower.includes("unexpected eof") ||
    lower.includes("network request failed") ||
    lower.includes("fetch failed") ||
    lower.includes("dns") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("http 429") ||
    lower.includes("overloaded") ||
    lower.includes("http 500") ||
    lower.includes("http 502") ||
    lower.includes("http 503") ||
    lower.includes("http 504") ||
    lower.includes("bad gateway") ||
    lower.includes("service unavailable") ||
    lower.includes("gateway timeout")
  );
}

/**
 * 因网络抖动、上游超时、断流耗尽、429/5xx 等可恢复故障落成 failed 的一轮：
 * 给暂停行和「继续工作」按钮，且不排 `replay`（重开会话后依旧可以一键接上进度）。
 */
export function isRecoverableFailedRun(run: RunView): boolean {
  if (run.status !== "failed") return false;
  // 只看 daemon 落盘的 run.error / 流内 error 行，不抢 `streamError`（本地 gRPC 断流需先尝试续流重连）。
  if (isRecoverableFailure(run.error?.code, run.error?.message)) return true;
  return run.items.some((i) => i.kind === "error" && isRecoverableFailure(i.code, i.message));
}

/**
 * 收了尾却没留下任何原因的一轮：daemon 被重启时连接先断，客户端重连回来只同步到
 * `status=failed`，那条 `daemon_restarted` 的 error 事件从没到过 renderer。
 *
 * 2026-10-31 07:13 的现场就是这样：文件变更行之后直接是输入框，没有红卡、没有暂停行，
 * 用户读到的是「会话突然就结束了，什么提示都没有」。引擎侧正常失败一定会带 error（run 级
 * 或流里一条），所以「failed 且一处原因都没有」只能来自事件丢失，按中断处理：给暂停行
 * 和「继续」，用户至少知道停在哪、能不能接着跑。
 *
 * 与 `isStreamInterruptedRun` 一样排 `replay`：历史行不该凭一个缺字段长出一条暂停行。
 */
function isUnexplainedFailedRun(run: RunView): boolean {
  if (run.replay) return false;
  if (run.status !== "failed") return false;
  if (run.error) return false;
  if ((run.streamError ?? "").trim() !== "") return false;
  return !run.items.some((i) => i.kind === "error");
}

/**
 * User hit Stop: run is cancelled on the engine but the thread can continue with a follow-up turn.
 *
 * `replay` 行同样算数。以前这里排掉重开会话恢复出来的行，于是同一个会话有两种形状：停下来的
 * 那轮开着时有一条 Pause 行、跟在后面的一次继续被折进它；重开一次，Pause 行消失、那次继续
 * 却长成自己的一轮（实测：黄山会话重启后「11111」成了独立气泡）。停止是**这一轮的属性**，
 * 不因为客户端重读了历史就消失。
 */
export function isUserStoppedRun(run: RunView): boolean {
  if (run.status !== "cancelled") return false;
  return run.items.some(
    (i) =>
      i.kind === "tool" ||
      i.kind === "assistant" ||
      i.kind === "reasoning" ||
      i.kind === "approval" ||
      i.kind === "plan",
  );
}

function runContinueReasonSingle(run: RunView): RunContinueReason | null {
  if (isBudgetPausedRun(run)) return "budget";
  if (
    isStreamInterruptedRun(run) ||
    isDaemonRestartedRun(run) ||
    isRecoverableFailedRun(run) ||
    isUnexplainedFailedRun(run)
  ) {
    return "stream_interrupted";
  }
  // 用户按的停止不是暂停：这一轮结束了，不再提供「继续工作」。想接着做就再发一条——
  // 那是新的一轮（下面 `checkpointReasonForRun` 仍会给它一条「任务已取消」的结束行）。
  return null;
}

/** When `runs` is set, pause UI follows the latest merged continuation turn (not the anchor). */
export function runContinueReason(run: RunView, runs?: readonly RunView[]): RunContinueReason | null {
  if (runs) {
    const chain = continueMergedChildRuns(run.runId, runs);
    if (chain.length > 0) {
      return runContinueReasonSingle(chain[chain.length - 1]!);
    }
  }
  return runContinueReasonSingle(run);
}

export function runShowsContinueWorking(run: RunView): boolean {
  return runContinueReason(run) !== null;
}

/**
 * Wire token for silent Continue Working. UI hides this user bubble.
 * `laji-runtime` expands it before the Loop so the model resumes the same task (history + todos).
 */
export const SILENT_CONTINUE_PROMPT = "continue";

export function isSilentContinuePrompt(prompt: string): boolean {
  return prompt.trim().toLowerCase() === SILENT_CONTINUE_PROMPT;
}

/**
 * Parent run that was paused/stopped and may spawn a merged continuation turn.
 *
 * Only the run's **own** pause receipt counts (budget / stop / stream loss): the continuation turn
 * answers that receipt. A pause further up the chain must not be inherited — it says the segment
 * after *it* is a continuation, nothing about later turns. Walking `parentRunId` up made every
 * turn after the chain a "continuation" too: real session 435d3a82 (root budget-paused → 647b7cbd
 * continue, also paused → 21e1e1c6 continue, finished cleanly → the user's typed follow-up) folded
 * that follow-up into 647b7cbd's row — bubble gone, rows spliced after the previous turn's
 * conclusion. Reopening the session replays those rows with `replay: true` — that is a transport
 * detail (`runMetaFromSummary` marks every terminal turn), so it must not decide whether a turn
 * *was* paused: the anchor/test here is replay-blind on purpose, or the same session would show
 * one shape while open and another after a restart.
 */
export function isContinueMergeAnchor(run: RunView): boolean {
  return runContinueReasonSingle(run) !== null;
}

/** Follow-up turn after Continue Working — rendered inside the anchor run, not a new timeline row. */
export function isContinueMergedChildRun(run: RunView, runs: readonly RunView[]): boolean {
  if (!run.parentRunId || run.parallel === true) return false;
  // Delegated sub-agent children are mirrored in delegate cards only. Without this a
  // stopped/paused parent would swallow them as "continuation turns": their items get
  // spliced into the anchor timeline (scrambling the step stream) and their
  // `# Handoff pack` prompt leaks into the pause-tail follow-up box.
  //
  // Identity is `RunMeta.subagent` (daemon RunKind, or the host's mirror/overlay builder).
  // The prompt check is only the fallback for rows built before that flag: a live mirror row
  // carries `subtaskModalPrompt(task)`, so a marker-only test let a delegated child pass as a
  // continuation turn and its own rows — sub-agent steps, `mediaRejected` notes — rendered in
  // the parent's timeline.
  if (run.subagent === true || isSubagentHandoffPrompt(run.prompt)) return false;
  const parent = runs.find((r) => r.runId === run.parentRunId);
  if (!parent) return false;
  return isContinueMergeAnchor(parent);
}

export function continueMergedChildRuns(parentRunId: string, runs: readonly RunView[]): RunView[] {
  const parent = parentRunId.trim();
  if (!parent) return [];
  const chain: RunView[] = [];
  let currentId = parent;
  for (;;) {
    const child = runs.find((r) => r.parentRunId === currentId && isContinueMergedChildRun(r, runs));
    if (!child) break;
    chain.push(child);
    currentId = child.runId;
  }
  return chain;
}

/** Single timeline run: anchor metadata + chained items/status from continuation turns. */
export type ContinuePauseCheckpoint = {
  id: string;
  reason: RunContinueReason;
  budget?: Extract<RunItem, { kind: "budgetLimit" }>;
  resumeRunId: string;
  /** Text sent on Continue from this checkpoint (shown in the fold only). */
  savedFollowUp: string;
  /**
   * Images that turn carried.
   *
   * 附件属于**发送它的那一段**：`RunView.explicitPaths` 会被整轮顶部那条用户气泡整块渲染
   * （`user-msg-images`），把续跑段的并回锚点就会让「补充框里贴的图」跑到上面那条旧气泡上。
   */
  savedAttachments: string[];
  /** Show the Continue working control on this row. */
  active: boolean;
  /** User already continued past this checkpoint (timeline marker, not current pause). */
  continued: boolean;
};

function checkpointReasonForRun(run: RunView): RunContinueReason | null {
  // daemon 重启 / 可恢复网络或上游故障判死的这一轮：引擎侧没有活着的流可重连，只能开新 turn
  // 续跑 —— 和预算暂停同形，所以给它一条暂停行。普通本地断流仍然不插行（那个动作是去重连，不是暂停）。
  if (isDaemonRestartedRun(run) || isRecoverableFailedRun(run) || isUnexplainedFailedRun(run)) {
    return "stream_interrupted";
  }
  const direct = runContinueReasonSingle(run);
  if (direct && direct !== "stream_interrupted") return direct;
  if (budgetLimitItem(run)) return "budget";
  if (isUserStoppedRun(run)) return "cancelled";
  return null;
}

function followUpSentAfter(run: RunView | undefined): string {
  if (!run) return "";
  const trimmed = run.prompt.trim();
  if (!trimmed || isSilentContinuePrompt(trimmed)) return "";
  return trimmed;
}

/** Images of the continuation turn — folded into the pause row, never onto the anchor's bubble. */
function followUpAttachments(run: RunView | undefined): string[] {
  if (!run) return [];
  return (run.explicitPaths ?? []).filter(isImagePath);
}

/** Pause harness rows inserted into the activity stream (persist after Continue). */
export function continuePauseCheckpoints(anchorRunId: string, runs: readonly RunView[]): ContinuePauseCheckpoint[] {
  const anchor = runs.find((r) => r.runId === anchorRunId);
  if (!anchor) return [];

  const chain = continueMergedChildRuns(anchorRunId, runs);
  const tailReason = runContinueReason(anchor, runs);
  const activeResumeRunId =
    tailReason !== null ? (chain.length > 0 ? chain[chain.length - 1]!.runId : anchor.runId) : null;

  const sequence = [anchor, ...chain];
  const out: ContinuePauseCheckpoint[] = [];

  for (let i = 0; i < sequence.length; i++) {
    const run = sequence[i]!;
    const next = sequence[i + 1];
    const reason = checkpointReasonForRun(run);
    if (!reason) continue;
    const stillPaused = runContinueReasonSingle(run) !== null;
    const continuedPast = next !== undefined;
    // 「任务已取消」是终态行：不等人继续，但也不能什么都不留 —— 否则这一轮在时间线上
    // 看起来就像自然说完了一样，用户分不出是自己停掉的。
    if (reason !== "cancelled" && !stillPaused && !continuedPast) continue;

    out.push({
      id: `pause-${run.runId}`,
      reason,
      budget: budgetLimitItem(run),
      resumeRunId: run.runId,
      savedFollowUp: followUpSentAfter(next),
      savedAttachments: followUpAttachments(next),
      active: activeResumeRunId === run.runId,
      continued: continuedPast,
    });
  }

  return out;
}

export type ContinueStreamBlock =
  | { kind: "stream"; items: RunItem[]; keySuffix: string }
  | { kind: "pause"; checkpoint: ContinuePauseCheckpoint };

/** Split merged stream items with inline Pause rows at each continue checkpoint. */
export function buildContinueStreamBlocks(
  anchorRunId: string,
  visibleItems: RunItem[],
  runs: readonly RunView[],
): ContinueStreamBlock[] {
  const anchor = runs.find((r) => r.runId === anchorRunId);
  if (!anchor) return [{ kind: "stream", items: visibleItems, keySuffix: "all" }];

  const chain = continueMergedChildRuns(anchorRunId, runs);
  const checkpoints = continuePauseCheckpoints(anchorRunId, runs);
  if (checkpoints.length === 0) {
    return [{ kind: "stream", items: visibleItems, keySuffix: "all" }];
  }

  const splitAt: Array<{ index: number; checkpoint: ContinuePauseCheckpoint }> = [];
  let cursor = anchor.items.length;
  for (const cp of checkpoints) {
    if (cp.resumeRunId === anchor.runId) {
      splitAt.push({ index: cursor, checkpoint: cp });
      continue;
    }
    const idx = chain.findIndex((c) => c.runId === cp.resumeRunId);
    if (idx < 0) continue;
    let index = anchor.items.length;
    for (let j = 0; j <= idx; j++) index += chain[j]!.items.length;
    splitAt.push({ index, checkpoint: cp });
  }

  splitAt.sort((a, b) => a.index - b.index);
  const blocks: ContinueStreamBlock[] = [];
  let start = 0;
  for (const { index, checkpoint } of splitAt) {
    if (index > start) {
      blocks.push({ kind: "stream", items: visibleItems.slice(start, index), keySuffix: `${start}-${index}` });
    }
    blocks.push({ kind: "pause", checkpoint });
    start = index;
  }
  if (start < visibleItems.length) {
    blocks.push({ kind: "stream", items: visibleItems.slice(start), keySuffix: `${start}-end` });
  }
  return blocks.length > 0 ? blocks : [{ kind: "stream", items: visibleItems, keySuffix: "all" }];
}

export function mergeContinueChainRun(anchor: RunView, runs: readonly RunView[]): RunView {
  const chain = continueMergedChildRuns(anchor.runId, runs);
  if (chain.length === 0) return anchor;
  const tail = chain[chain.length - 1]!;
  return {
    ...tail,
    runId: anchor.runId,
    prompt: anchor.prompt,
    parentRunId: anchor.parentRunId,
    mode: tail.mode ?? anchor.mode,
    modelId: tail.modelId ?? anchor.modelId,
    // 只拿锚点自己的附件：续跑段的图由折叠框自己渲染（`ContinuePauseCheckpoint.savedAttachments`）。
    explicitPaths: anchor.explicitPaths,
    openFilesCount: anchor.openFilesCount,
    selection: anchor.selection,
    createdAtMs: anchor.createdAtMs,
    replay: anchor.replay,
    items: [...anchor.items, ...chain.flatMap((c) => c.items)],
    todos: tail.todos.length > 0 ? tail.todos : anchor.todos,
    metrics: continueChainMetrics(anchor, chain),
    changes: continueChainChanges(anchor, chain),
    streamError: tail.streamError ?? anchor.streamError,
    restored: tail.restored ?? anchor.restored,
  };
}

/**
 * 整轮（锚点 + 续跑链）的文件变更：各段自己的终态汇总按 path 合并，行数累加、先见的 kind 保留。
 *
 * 续跑段与锚点是同一行、收尾卡只渲染一张，所以它必须覆盖整条链。原来取
 * `tail.changes ?? anchor.changes`：续跑段还在跑时 `tail.changes` 仍为 null，卡片显示的其实是**上一段**
 * 的记录；续跑段一有产出，上一段的记录又整块消失。
 *
 * `checkpointId` 取链上最后一个有变更的段（与原来 `tail ?? anchor` 的落点一致），所以撤销按钮仍指向
 * 那一段的检查点——卡片列的是整轮、撤销作用于最后一段，这是「整轮只有一张卡」的代价。
 */
export function continueChainChanges(anchor: RunView, chain: readonly RunView[]): RunView["changes"] {
  const lists: FileChange[][] = [];
  let checkpointId = "";
  for (const run of [anchor, ...chain]) {
    // 段级口径与单段轮次一致：能拿到 daemon 的汇总就用它；拿不到（失败 / 取消路径不发汇总）就从
    // 这一段的逐次写入行回滚一份，否则「继续之后又被停掉」的那一段会整块从卡面消失。
    const changes = run.changes ?? rollupRunChanges(run.items);
    if (!changes) continue;
    if (changes.checkpointId !== "") checkpointId = changes.checkpointId;
    lists.push(changes.files);
  }
  const files = accumulateFileChanges(lists);
  if (files.length === 0) return null;
  return { checkpointId, files };
}

/**
 * 整轮（锚点 + 续跑链）的用量：各段首尾相接跑完，token / 费用 / 墙钟相加（对应会话级的
 * `conversationUsage`，那里也是逐 run 相加）。`profile` 取最后一个报过的段，`cached` 取「任一段命中」。
 */
export function continueChainMetrics(anchor: RunView, chain: readonly RunView[]): RunView["metrics"] {
  const reported = [anchor, ...chain]
    .map((r) => r.metrics)
    .filter((m): m is NonNullable<RunView["metrics"]> => m !== null && m !== undefined);
  if (reported.length === 0) return null;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  let wallMs = 0;
  let costUsdMicros = 0;
  let cacheReadTokens = 0;
  let cached = false;
  let profile = "";
  let modelCalls = 0;
  for (const m of reported) {
    inputTokens += m.inputTokens;
    outputTokens += m.outputTokens;
    toolCalls += m.toolCalls;
    wallMs += m.wallMs;
    costUsdMicros += m.costUsdMicros;
    cacheReadTokens += m.cacheReadTokens;
    cached = cached || m.cached;
    modelCalls += m.modelCalls;
    if (m.profile !== "") profile = m.profile;
  }
  return { inputTokens, outputTokens, toolCalls, wallMs, costUsdMicros, cacheReadTokens, cached, profile, modelCalls };
}

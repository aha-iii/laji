/**
 * 「默认收起过程」（设置 → 对话 → 过程显示）的初始展开态判定。
 *
 * 收起 = **只显示结论**：Think 行、工具行、中间说明一起隐藏，上方留一行
 * 「工作过程 · N 步」可点开。结论、审批卡、失败错误行不参与收起。
 *
 * 一轮 = **时间线上渲染的一轮**（`visibleRunsOf` / `visibleTimelineRuns`）：桌面会话的后续轮
 * 是子轮（`parentRunId` 指向前一轮，见 `runsInSessionChain` 的 root + follow-ups）—— 它们都是
 * 各自独立的一轮。子 agent / 并行分支 / 合并续跑 / plan 合并子轮同样带 `parentRunId`，但由
 * `visibleRunsOf` 在调用方滤掉，**不单独成轮**。判定只看「倒数位置」，所以会话 ≤ M 轮时全在
 * 最近 M 轮窗口内 → 自然全部展开。
 */

import { isTerminalStatus, type RunStatus } from "./events";

export interface ProcessCollapsePrefs {
  /** 默认收起过程（开关）。未设置 = 不收起。 */
  processDefaultCollapsed?: boolean;
  /** 最近这几轮保持展开；0 = 全部收起。未设置 = {@link DEFAULT_PROCESS_KEEP_RECENT_TURNS}。 */
  processKeepRecentTurns?: number;
}

/** 最近保持展开的轮数上限（与设置页 stepper 的 max 一致）。 */
export const MAX_PROCESS_KEEP_RECENT_TURNS = 50;

export const DEFAULT_PROCESS_KEEP_RECENT_TURNS = 1;

/** 判定需要的 run 视图（`RunView` 的结构子集）。 */
export interface ProcessCollapseRun {
  runId: string;
  /** 仅作结构说明：后续轮也是子轮，所以窗口**不**按这个字段过滤（过滤在 `visibleRunsOf`）。 */
  parentRunId?: string | null;
  createdAtMs: number;
  status: RunStatus;
}

/** 归一化设置值：非整数 / 越界一律回落到默认，避免坏配置把用户的过程全折了。 */
export function normalizeProcessKeepRecentTurns(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_PROCESS_KEEP_RECENT_TURNS;
  return Math.min(MAX_PROCESS_KEEP_RECENT_TURNS, Math.max(0, Math.round(raw)));
}

/**
 * 会话里「时间线上渲染的轮」的倒序号：0 = 最新一轮；不在集合里返回 `null`。
 *
 * 传进来的必须是**时间线渲染的轮**（`visibleRunsOf`）：桌面会话的后续轮是子轮，拿 `!parentRunId`
 * 当「轮」会把多轮会话算成只有第一轮 —— 倒数位置永远算不出（返回 `null` 或 0），于是
 * 「默认收起过程」全线失效（2026-10-11 修）。`createdAtMs` 相等时保持入参顺序。
 */
export function turnIndexFromEnd(
  runId: string,
  turns: readonly ProcessCollapseRun[],
): number | null {
  /** 防御：宿主传进来的可能是 undefined（不同宿主接的 prop 不同）。宁可不收，也不能让渲染层抛错白屏。 */
  const list = Array.isArray(turns) ? turns : [];
  const ordered = [...list].sort((a, b) => a.createdAtMs - b.createdAtMs);
  const index = ordered.findIndex((r) => r.runId === runId);
  return index < 0 ? null : ordered.length - 1 - index;
}

/**
 * 这一轮的过程初始是否收起。
 *
 * fail-open（不自动收起）：开关关、非终态（运行中 / 待审批 —— 待答问题与待审批都会让 run
 * 停在非终态，因此天然被这一条覆盖）、失败轮（错误行必须第一眼可见）。
 */
export function initialProcessCollapsed(
  run: ProcessCollapseRun,
  turns: readonly ProcessCollapseRun[],
  prefs: ProcessCollapsePrefs | null | undefined,
): boolean {
  if (prefs?.processDefaultCollapsed !== true) return false;
  if (!isTerminalStatus(run.status)) return false;
  if (run.status === "failed") return false;
  const indexFromEnd = turnIndexFromEnd(run.runId, turns);
  if (indexFromEnd === null) return false;
  return indexFromEnd >= normalizeProcessKeepRecentTurns(prefs.processKeepRecentTurns);
}

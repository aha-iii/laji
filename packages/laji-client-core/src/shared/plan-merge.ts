import type { RunView, UiMode } from "./model";

/** Plan run spawned by Agent `switch_mode` (parent is non-plan). */
export function isSwitchModePlanChild(run: RunView, runs: readonly RunView[]): boolean {
  if (run.mode !== "plan" || run.parentRunId == null) return false;
  const parent = runs.find((r) => r.runId === run.parentRunId);
  return parent != null && parent.mode !== "plan";
}

/** Execution continuation of an Agent→Plan branch (hidden from main timeline). */
export function isPlanExecContinuation(run: RunView, runs: readonly RunView[]): boolean {
  if (run.parentRunId == null) return false;
  const planParent = runs.find((r) => r.runId === run.parentRunId);
  if (!planParent) return false;
  if (!isSwitchModePlanChild(planParent, runs)) return false;
  // 计划批准后 daemon 会点名它派发的那一条执行轮（`continuationRunId`）。点名了就以它为准：
  // 之后用户自己再发的后续消息，`parentRunId` 仍然指向这条 plan run，但那是**新的一轮对话**，
  // 必须留在时间线上。仅凭父子关系判定会把用户的续聊也折进 Agent 那一行，界面上看不出
  // 「计划已经结束，这是我又问的一轮」。`continuationRunId` 缺失（旧 daemon / 历史会话）时才回退到父子关系。
  const planItem = planParent.items.find((i) => i.kind === "plan");
  const declared = planItem?.kind === "plan" ? planItem.continuationRunId : null;
  if (declared) return run.runId === declared;
  return true;
}

/** Composer-native Plan: deliver plan card only; Build does not spawn execution. */
export function isNativePlanDeliverOnly(run: RunView): boolean {
  return run.mode === "plan" && run.parentRunId == null;
}

/** Plan card Build should spawn execution continuation (Agent→Plan path). */
export function planApprovesWithExecution(planRun: RunView, runs: readonly RunView[]): boolean {
  if (planRun.mode !== "plan" || planRun.parentRunId == null) return false;
  const parent = runs.find((r) => r.runId === planRun.parentRunId);
  return parent != null && parent.mode !== "plan";
}

export interface AgentPlanMerge {
  planChild: RunView;
  execRun: RunView | null;
}

/** Agent turn absorbs switch_mode Plan child + optional execution continuation. */
export function resolveAgentPlanMerge(agentRun: RunView, runs: readonly RunView[]): AgentPlanMerge | null {
  if (agentRun.mode === "plan") return null;
  const planChild = runs.find((r) => r.parentRunId === agentRun.runId && isSwitchModePlanChild(r, runs));
  if (!planChild) return null;

  const planItem = planChild.items.find((i) => i.kind === "plan");
  const execByParent = runs.find((r) => r.parentRunId === planChild.runId && isPlanExecContinuation(r, runs));
  const execById =
    planItem?.kind === "plan" && planItem.continuationRunId
      ? runs.find((r) => r.runId === planItem.continuationRunId) ?? null
      : null;
  return { planChild, execRun: execByParent ?? execById };
}

/** Runs merged into a parent turn — omit from standalone timeline rows. */
export function isPlanMergedChildRun(run: RunView, runs: readonly RunView[]): boolean {
  return isSwitchModePlanChild(run, runs) || isPlanExecContinuation(run, runs);
}

/** Run already delivered a Plan card — hide duplicate prose answer. */
export function runHasPlanItem(items: readonly { kind: string }[]): boolean {
  return items.some((i) => i.kind === "plan");
}

/** Final answer for plan execution: skip repeating `## Plan` markdown bodies. */
export function shouldShowPlanExecFinalAnswer(
  text: string,
  terminal: boolean,
  items: readonly { kind: string }[] = [],
): boolean {
  if (!terminal) return false;
  if (runHasPlanItem(items)) return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (/^\[System:\s*Empty message content saniti[sz]ed to satisfy protocol\]$/i.test(trimmed)) return false;
  if (/^##\s+Plan\b/m.test(trimmed)) return false;
  return true;
}

export function parentAgentMode(run: RunView, runs: readonly RunView[]): UiMode | null {
  if (!run.parentRunId) return null;
  return runs.find((r) => r.runId === run.parentRunId)?.mode ?? null;
}

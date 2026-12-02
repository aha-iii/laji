import type { RunStatus } from "@laji/client-core/shared/events";
import { isTerminalStatus } from "@laji/client-core/shared/events";
import type { RunView } from "@laji/client-core/shared/model";
import { isDelegatedSubagentChildRun } from "@laji/client-core/shared/reducer";
import { isSubagentHandoffPrompt } from "@laji/client-core/shared/subagent-spawn";

/** Runs actively on the daemon — excludes `created` (composer queue / 排队启动). */
export function isLiveTaskHubRun(status: RunStatus): boolean {
  return status === "executing" || status === "awaiting";
}

/**
 * Composer task hub / parallel section only — excludes delegated sub-agent child runs
 * (those belong in「委派子任务」inside the parent activity stream).
 */
export function isComposerSideTaskRun(run: RunView, allRuns?: readonly RunView[]): boolean {
  if (allRuns && isDelegatedSubagentChildRun(run, allRuns)) return false;
  // `RunMeta.subagent` is the daemon-derived identity; the prompt marker below only covers
  // rows that predate it.
  if (run.subagent === true) return false;
  // Handoff-marker runs are delegated sub-agent children even when the parent's spawn
  // tool row is not bound yet (staged replay window) — never task-hub/parallel entries.
  if (isSubagentHandoffPrompt(run.prompt)) return false;
  if (run.parallel === true) return true;
  return run.parentRunId == null;
}

export function liveTaskHubRuns(runs: readonly RunView[], allRuns?: readonly RunView[]): RunView[] {
  const scope = allRuns ?? runs;
  return runs.filter((r) => !r.replay && isLiveTaskHubRun(r.status) && isComposerSideTaskRun(r, scope));
}

/**
 * 是否展示「运行中 / 排队中」徽标与任务面板。
 *
 * 只跟踪一个主 Run 时一律隐藏 —— 那是普通对话，多一排徽标只是噪声。只有真的存在并行分支
 * （`parallel === true`）、同时在跑的第二个 Run，或有排队条目时才露头。
 */
export function shouldShowTaskHub(liveRuns: readonly RunView[], queuedCount: number): boolean {
  if (queuedCount > 0) return true;
  if (liveRuns.length > 1) return true;
  return liveRuns.some((r) => r.parallel === true);
}

export function orderTaskHubRuns(runs: readonly RunView[], mainRunId: string | null): RunView[] {
  if (!mainRunId) return [...runs];
  return [...runs].sort((a, b) => {
    if (a.runId === mainRunId) return -1;
    if (b.runId === mainRunId) return 1;
    return a.createdAtMs - b.createdAtMs;
  });
}

export function isTerminalTaskHubRun(status: RunStatus): boolean {
  return isTerminalStatus(status);
}

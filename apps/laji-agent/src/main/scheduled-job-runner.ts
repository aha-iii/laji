// Run a scheduled fire on the main process (no renderer workspace / model state required).

import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import {
  normalizeJobPick,
  resolveScheduledJobModelId,
  resolveScheduledJobWorkspacePath,
  scheduledJobPrompt,
  scheduledJobSendOptions,
} from "../shared/scheduled-job-run";
import { WORKBENCH_DIR_NAME } from "../shared/state";

import type { DesktopSessionController } from "./session";
import type { ScheduledJobFirePayload } from "./scheduled-job-ticker";
import type { ScheduledJobsStore } from "./scheduled-jobs-store";
import type { StateStore } from "./state-store";

export interface ScheduledJobRunnerDeps {
  store: StateStore;
  scheduledJobs: ScheduledJobsStore;
  controller: DesktopSessionController;
  openWorkspace: (path: string) => boolean;
  userDataDir: string;
  defaultModelId: () => string;
  log: Logger;
  onJobsUpdated: () => void;
}

function failFire(deps: ScheduledJobRunnerDeps, jobId: string, fireId: string, note: string): void {
  if (deps.scheduledJobs.failScheduledFire(jobId, fireId, note)) {
    deps.onJobsUpdated();
  }
}

/** CreateRun for one cron/manual fire; patches fire row on failure. */
export async function runScheduledJobFire(
  deps: ScheduledJobRunnerDeps,
  payload: ScheduledJobFirePayload,
): Promise<void> {
  const prompt = payload.prompt.trim();
  if (!prompt) {
    failFire(deps, payload.jobId, payload.fireId, "no_run");
    return;
  }

  const workbenchPath = path.join(deps.userDataDir, WORKBENCH_DIR_NAME);
  const wsPath = resolveScheduledJobWorkspacePath(
    payload.workspacePath,
    deps.store.recentWorkspaces,
    workbenchPath,
  );
  if (!wsPath) {
    deps.log.warn(`scheduled job ${payload.jobId}: no workspace (fire ${payload.fireId})`);
    failFire(deps, payload.jobId, payload.fireId, "no_run");
    return;
  }

  if (!deps.openWorkspace(wsPath)) {
    deps.log.warn(`scheduled job ${payload.jobId}: workspace open blocked (fire ${payload.fireId})`);
    failFire(deps, payload.jobId, payload.fireId, "no_run");
    return;
  }

  const pick = normalizeJobPick(payload.pick);
  const modelId = resolveScheduledJobModelId(pick, deps.defaultModelId());
  try {
    await deps.controller.runScheduledAutomation({
      text: scheduledJobPrompt(prompt, pick),
      mode: pick.mode,
      modelId,
      sandboxScope: pick.sandboxScope,
      memoryPolicy: pick.memoryPolicy,
      options: scheduledJobSendOptions(pick, payload.jobId, payload.fireId),
    });
  } catch (e) {
    deps.log.error(
      `scheduled job run failed (${payload.jobId}/${payload.fireId}): ${e instanceof Error ? e.message : String(e)}`,
    );
    failFire(deps, payload.jobId, payload.fireId, "create_run_failed");
  }
}

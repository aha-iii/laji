// Match persisted fire rows to daemon runs (scheduled jobs are hidden from runs:list).

import { runStatusFromProto } from "@laji/client-core/shared/events";
import type { DaemonClient } from "@laji/client-core/daemon/client";

import type { ScheduledJobsStore } from "./scheduled-jobs-store";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

function fireStartedMs(fireId: string): number {
  const m = /^f-(\d+)$/.exec(fireId.trim());
  return m ? Number(m[1]) : 0;
}

function runStatusLabel(status: string): string {
  return status;
}

/** Patch running fires from ListRuns / GetRun; returns whether any job row changed. */
export async function reconcileScheduledJobFires(
  store: ScheduledJobsStore,
  client: DaemonClient,
): Promise<boolean> {
  const jobs = store.list();
  if (!jobs?.length) return false;
  // 不设窗口：发起得早的 fire 会因为「最近 N 条」里没有它而被误判成 no_matching_run。
  const raw = await client.listRuns(0, false, true);
  let dirty = false;

  for (const job of jobs) {
    for (const fire of job.fires ?? []) {
      if (fire.status !== "running") continue;

      let summary =
        fire.runId.trim() !== ""
          ? raw.find((r) => r.run_id === fire.runId)
          : undefined;

      if (!summary) {
        const started = fireStartedMs(fire.id);
        summary = raw.find((r) => {
          if (r.schedule_job_id?.trim() !== job.id) return false;
          const created = Number(r.created_at_ms) || 0;
          if (!started) return true;
          return Math.abs(created - started) <= 180_000;
        });
      }

      if (!summary) {
        const started = fireStartedMs(fire.id);
        if (started > 0 && Date.now() - started > 600_000) {
          store.patchFire(job.id, fire.id, {
            status: "fail",
            label: "",
            duration: "—",
            note: "no_matching_run",
          });
          dirty = true;
        }
        continue;
      }

      const status = runStatusFromProto(summary.status);
      if (!TERMINAL.has(status)) {
        if (fire.runId.trim() === "" && summary.run_id) {
          store.patchFire(job.id, fire.id, { runId: summary.run_id });
          dirty = true;
        }
        continue;
      }

      const created = Number(summary.created_at_ms) || 0;
      const updated = Number(summary.updated_at_ms) || created;
      const sec = updated > created ? Math.max(1, Math.round((updated - created) / 1000)) : 0;
      const ok = status === "completed";
      store.patchFire(job.id, fire.id, {
        status: ok ? "success" : "fail",
        label: "",
        runId: summary.run_id,
        duration: sec > 0 ? `${sec}s` : "—",
        note: ok ? "" : runStatusLabel(status),
      });
      dirty = true;
    }
  }

  return dirty;
}

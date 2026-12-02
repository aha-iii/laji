// Main-process scheduler: reads `scheduled-jobs.json` and fires due jobs.

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import {
  cronMinuteKey,
  evaluateScheduledJobDue,
  formatFireTimestamp,
  zonedDateParts,
} from "../shared/schedule-eval";
import type { PersistedScheduledJob } from "../shared/scheduled-jobs";

import type { ScheduledJobsStore } from "./scheduled-jobs-store";

export interface ScheduledJobFirePayload {
  jobId: string;
  fireId: string;
  title: string;
  prompt: string;
  workspacePath: string;
  pick: object;
}

const TICK_MS = 30_000;

export class ScheduledJobTicker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly firedCronMinute = new Map<string, string>();

  constructor(
    private readonly store: ScheduledJobsStore,
    private readonly log: Logger,
    private readonly onFire: (payload: ScheduledJobFirePayload) => void,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Exposed for tests. */
  async tick(): Promise<void> {
    const jobs = this.store.list();
    if (!jobs || jobs.length === 0) return;
    const now = new Date();
    for (const job of jobs) {
      try {
        await this.maybeFire(job, now);
      } catch (e) {
        this.log.error(
          `scheduled job tick failed (${job.id}): ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  private async maybeFire(job: PersistedScheduledJob, now: Date): Promise<void> {
    const result = evaluateScheduledJobDue(job, now, this.firedCronMinute);
    if (!result.due) return;
    if (this.store.hasRunningFire(job.id)) {
      this.log.info(`scheduled job ${job.id} skipped: previous fire still running`);
      return;
    }

    const tz = job.tz?.trim() || "Asia/Shanghai";
    const at = formatFireTimestamp(now, tz);
    const begun = this.store.beginScheduledFire(job.id, at);
    if (!begun) return;

    if (result.kind === "cron" && result.minuteKey) {
      this.firedCronMinute.set(job.id, result.minuteKey);
    } else if (result.kind === "cron") {
      const parts = zonedDateParts(now, tz);
      this.firedCronMinute.set(job.id, cronMinuteKey(parts));
    }

    this.log.info(`scheduled job fire ${job.id} (${job.title}) at ${at}`);
    this.onFire({
      jobId: job.id,
      fireId: begun.fire.id,
      title: job.title,
      prompt: job.prompt,
      workspacePath: job.workspacePath,
      pick: begun.job.pick,
    });
  }
}

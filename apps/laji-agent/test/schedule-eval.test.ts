import { describe, expect, it } from "vitest";

import {
  cronMatches,
  evaluateScheduledJobDue,
  formatNextTriggerLabel,
  zonedDateParts,
} from "../src/shared/schedule-eval";
import type { PersistedScheduledJob } from "../src/shared/scheduled-jobs";

function baseJob(over: Partial<PersistedScheduledJob> = {}): PersistedScheduledJob {
  return {
    id: "job-1",
    title: "t",
    workspace: "",
    workspacePath: "",
    schedule: "",
    cron: "15 9 * * 1-5",
    tz: "Asia/Shanghai",
    mode: "",
    next: "",
    last: "",
    enabled: true,
    prompt: "p",
    createdAtMs: Date.UTC(2026, 8, 28, 0, 0, 0),
    sched: { freq: "cron", every: "weekday", time: "09:15" },
    pick: { mode: "auto", skills: [], connectors: [], expertIds: [] },
    fires: [],
    ...over,
  };
}

describe("schedule-eval", () => {
  it("matches weekday cron at 09:15 Shanghai", () => {
    const parts = zonedDateParts(new Date("2026-09-29T01:15:00.000Z"), "Asia/Shanghai");
    expect(parts.hour).toBe(9);
    expect(parts.minute).toBe(15);
    expect(parts.dayOfWeek).toBe(2);
    expect(cronMatches("15 9 * * 1-5", parts)).toBe(true);
  });

  it("does not match wrong minute", () => {
    const parts = zonedDateParts(new Date("2026-09-29T01:14:00.000Z"), "Asia/Shanghai");
    expect(cronMatches("15 9 * * 1-5", parts)).toBe(false);
  });

  it("fires cron once per minute key", () => {
    const job = baseJob();
    const now = new Date("2026-09-29T01:15:10.000Z");
    const map = new Map<string, string>();
    const first = evaluateScheduledJobDue(job, now, map);
    expect(first.due).toBe(true);
    expect(first.minuteKey).toBeTruthy();
    map.set(job.id, first.minuteKey!);
    const second = evaluateScheduledJobDue(job, now, map);
    expect(second.due).toBe(false);
  });

  it("skips disabled jobs", () => {
    const job = baseJob({ enabled: false });
    const now = new Date("2026-09-29T01:15:00.000Z");
    expect(evaluateScheduledJobDue(job, now, new Map()).due).toBe(false);
  });

  it("formats next trigger as absolute datetime", () => {
    const job = baseJob();
    const now = new Date("2026-09-29T05:30:00.000Z");
    const label = formatNextTriggerLabel(job, now);
    expect(label).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(label).not.toBe("—");
  });
});

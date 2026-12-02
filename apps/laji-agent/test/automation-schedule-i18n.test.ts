import { describe, expect, it } from "vitest";

import { formatScheduleSummary, jobScheduleLabel } from "../src/renderer/automation/automation-i18n";
import { translate } from "../src/renderer/i18n";
import type { MessageKey } from "../src/renderer/i18n";

const zh = (key: MessageKey, params?: Record<string, string | number>) =>
  translate("zh-CN", key, params);
const en = (key: MessageKey, params?: Record<string, string | number>) => translate("en", key, params);

/**
 * 定时任务的日程文案曾经在**创建时**就被写进存档（`job.schedule`），于是任务建在中文界面下、
 * 之后把界面切成英文，日志页副标题仍是「每 5 分钟」。这里钉住判据：显示时按当前语言从
 * `sched` + `cron` 重算，存档文案只在旧行缺结构化字段时兜底。
 */
const sched = {
  freq: "interval" as const,
  every: "day" as const,
  weekday: "1",
  time: "07:09",
  intervalN: "5",
  intervalUnit: "minute" as const,
  once: "",
  from: "",
  until: "",
};

/** 中文界面下创建、存档里 already 是中文文案的 5 分钟任务。 */
const stored = { sched, cron: "interval 300s", schedule: "每 5 分钟" };

describe("automation schedule label follows the current locale", () => {
  it("recomputes an interval label in the active language", () => {
    expect(jobScheduleLabel(stored, zh)).toBe("每 5 分钟");
    expect(jobScheduleLabel(stored, en)).toBe("Every 5 minutes");
  });

  it("falls back to the stored text when the row predates the structured fields", () => {
    expect(jobScheduleLabel({ schedule: "每 5 分钟" }, en)).toBe("每 5 分钟");
    expect(jobScheduleLabel({ sched, schedule: "每 5 分钟" }, en)).toBe("每 5 分钟");
  });

  it("reads a whole-hour interval without intervalUnit as hours", () => {
    const legacy = { cron: "interval 21600s" };
    expect(formatScheduleSummary(sched, legacy.cron, en)).toBe("Every 360 minutes");
    expect(
      formatScheduleSummary({ ...sched, intervalUnit: undefined as never }, legacy.cron, en),
    ).toBe("Every 6 hours");
  });

  it("keeps an explicit '60 minutes' as minutes", () => {
    expect(
      formatScheduleSummary({ ...sched, intervalN: "60", intervalUnit: "minute" }, "interval 3600s", en),
    ).toBe("Every 60 minutes");
  });
});

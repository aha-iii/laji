// Localised schedule summaries and template copy for automated tasks.

import type { MessageKey } from "../i18n";

import type { JobSchedule, ScheduleBuildError } from "./automation-model";

export type AutomationT = (key: MessageKey, params?: Record<string, string | number>) => string;

export const CRON_ONCE_MARKER = "一次";

/**
 * Schedule label for a stored job. `job.schedule` was rendered with whichever locale the job was
 * created in and is persisted as-is, so it stays stale after a language switch (a job made in
 * Chinese keeps 「每 5 分钟」 in the English UI). Recompute from the stable fields — `sched` + the
 * `cron` string — and keep the stored text only as the fallback for rows predating them.
 */
export function jobScheduleLabel(
  job: { sched?: JobSchedule; cron?: string; schedule?: string },
  t: AutomationT,
): string {
  const cron = (job.cron ?? "").trim();
  if (job.sched && cron) return formatScheduleSummary(job.sched, cron, t);
  return (job.schedule ?? "").trim();
}

export function formatScheduleSummary(sched: JobSchedule, cron: string, t: AutomationT): string {
  const c = cron.trim();
  if (c === CRON_ONCE_MARKER || sched.freq === "once") {
    const when = (sched.once || "").replace("T", " ").trim();
    return t("automation.schedule.once", { when: when || "—" });
  }
  const intervalMatch = /^interval\s+(\d+)s$/i.exec(c);
  if (intervalMatch) {
    const sec = Number(intervalMatch[1]);
    // Stored rows may predate `intervalUnit`: a whole-hour interval should still read as hours
    // rather than "300 minutes". Only infer when the field is absent/invalid, so an explicit
    // "60 minutes" stays minutes.
    const unitKind: "hour" | "minute" =
      sched.intervalUnit === "hour" || sched.intervalUnit === "minute"
        ? sched.intervalUnit
        : sec > 0 && sec % 3600 === 0
          ? "hour"
          : "minute";
    const n =
      unitKind === "hour" ? Math.max(1, Math.round(sec / 3600)) : Math.max(1, Math.round(sec / 60));
    const unit = unitKind === "hour" ? t("automation.form.unit.hour") : t("automation.form.unit.minute");
    return t("automation.schedule.interval", { n, unit });
  }
  const [hh, mm] = (sched.time || "07:09").split(":");
  const time = `${hh}:${mm}`;
  if (sched.every === "weekday") return t("automation.schedule.weekday", { time });
  if (sched.every === "week") {
    const wd = sched.weekday || "1";
    const weekday = t(`automation.form.weekday.${wd}` as MessageKey);
    return t("automation.schedule.week", { time, weekday });
  }
  return t("automation.schedule.day", { time });
}

export function buildSchedule(
  form: JobSchedule,
  t: AutomationT,
): { ok: true; schedule: string; cron: string; next: string } | { ok: false; error: ScheduleBuildError } {
  if (form.from && form.until && form.until < form.from) return { ok: false, error: "dateOrder" };
  if (form.freq === "once") {
    if (!form.once) return { ok: false, error: "onceRequired" };
    const when = form.once.replace("T", " ");
    const cron = CRON_ONCE_MARKER;
    return {
      ok: true,
      schedule: formatScheduleSummary({ ...form, freq: "once" }, cron, t),
      cron,
      next: when,
    };
  }
  if (form.freq === "interval") {
    const n = Number(form.intervalN);
    const sec = form.intervalUnit === "hour" ? n * 3600 : n * 60;
    if (!Number.isFinite(n) || n <= 0) return { ok: false, error: "intervalRequired" };
    if (sec < 300) return { ok: false, error: "intervalMin" };
    const cron = `interval ${sec}s`;
    const summary = formatScheduleSummary(form, cron, t);
    return { ok: true, schedule: summary, cron, next: summary };
  }
  const [hh, mm] = (form.time || "07:09").split(":");
  let cron = `${Number(mm)} ${Number(hh)} * * *`;
  if (form.every === "weekday") cron = `${Number(mm)} ${Number(hh)} * * 1-5`;
  if (form.every === "week") cron = `${Number(mm)} ${Number(hh)} * * ${form.weekday}`;
  const summary = formatScheduleSummary(form, cron, t);
  return { ok: true, schedule: summary, cron, next: summary };
}

export function fireRowLabel(
  row: { status: string; label: string },
  t: AutomationT,
): string {
  switch (row.status) {
    case "success":
      return t("automation.logs.ok");
    case "fail":
      return t("automation.logs.fail");
    case "skip":
      return t("automation.logs.skip");
    case "running":
      return t("automation.logs.running");
    default:
      return row.label.trim() || t("automation.logs.fail");
  }
}

export function fireNoteDisplay(note: string, t: AutomationT): string {
  const n = note.trim();
  if (!n || n === "—") return "—";
  if (n === "no_matching_run" || n === "no_run" || n === "create_run_failed") {
    return t("automation.logs.noRunCreated");
  }
  if (n === "app_closed" || n === "interrupted") return t("automation.logs.interrupted");
  if (n === "failed") return t("automation.logs.fail");
  // Legacy rows persisted with localized UI strings before note used stable keys.
  if (n === "Stopped when the app closed" || n === "上次没跑完就退出了") {
    return t("automation.logs.interrupted");
  }
  if (
    n.startsWith("No Agent run was created") ||
    n.startsWith("未创建 Agent Run")
  ) {
    return t("automation.logs.noRunCreated");
  }
  return n;
}

export function isNeverLastMarker(last: string): boolean {
  const s = last.trim();
  return s === "" || s === "—" || s === "未运行" || s === "Never run";
}

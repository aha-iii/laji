// Evaluate when a persisted scheduled job should fire (cron / interval / once).
// Used by the main-process ticker; no external cron dependency.

import type { PersistedScheduledFire, PersistedScheduledJob } from "./scheduled-jobs";

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday, 6 = Saturday (standard cron). */
  dayOfWeek: number;
}

const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock parts in an IANA timezone (e.g. Asia/Shanghai). */
export function zonedDateParts(date: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    dayOfWeek: DOW[get("weekday")] ?? 0,
  };
}

export function cronMinuteKey(parts: ZonedParts): string {
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}T${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
}

function fieldMatches(field: string, value: number): boolean {
  const f = field.trim();
  if (f === "*" || f === "?") return true;
  for (const token of f.split(",")) {
    const part = token.trim();
    if (part === "") continue;
    if (part.includes("/")) {
      const [base, stepRaw] = part.split("/");
      const step = Number(stepRaw);
      if (!Number.isFinite(step) || step <= 0) continue;
      const baseVal = base === "*" ? 0 : Number(base);
      if (!Number.isFinite(baseVal)) continue;
      if ((value - baseVal) % step === 0) return true;
      continue;
    }
    if (part.includes("-")) {
      const [a, b] = part.split("-").map((x) => Number(x.trim()));
      if (a !== undefined && b !== undefined && Number.isFinite(a) && Number.isFinite(b) && value >= a && value <= b) return true;
      continue;
    }
    const n = Number(part);
    if (Number.isFinite(n) && n === value) return true;
  }
  return false;
}

function normalizeDow(value: number): number {
  if (value === 7) return 0;
  return value;
}

/** Five-field cron: minute hour day month dow */
export function cronMatches(cron: string, parts: ZonedParts): boolean {
  const fields = cron.trim().split(/\s+/);
  const [minF, hourF, domF, monF, dowF] = fields;
  if (!minF || !hourF || !domF || !monF || !dowF) return false;
  const dow = normalizeDow(parts.dayOfWeek);
  const domOk = fieldMatches(domF, parts.day);
  const dowOk = fieldMatches(dowF, dow);
  if (domF !== "*" && dowF !== "*") {
    if (!domOk && !dowOk) return false;
  } else {
    if (!domOk || !dowOk) return false;
  }
  if (!fieldMatches(monF, parts.month)) return false;
  if (!fieldMatches(hourF, parts.hour)) return false;
  if (!fieldMatches(minF, parts.minute)) return false;
  return true;
}

function schedRecord(job: PersistedScheduledJob): Record<string, unknown> {
  const raw = job.sched;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as Record<string, unknown>;
}

function ymdInRange(parts: ZonedParts, from: string, until: string): boolean {
  const ymd = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
  if (from && ymd < from) return false;
  if (until && ymd > until) return false;
  return true;
}

function hasRunningFire(fires: PersistedScheduledFire[] | undefined): boolean {
  return (fires ?? []).some((f) => f.status === "running");
}

function lastFireMs(fires: PersistedScheduledFire[] | undefined): number {
  let max = 0;
  for (const f of fires ?? []) {
    const fromId = /^f-(\d+)$/.exec(f.id);
    if (fromId) {
      max = Math.max(max, Number(fromId[1]));
      continue;
    }
    const parsed = Date.parse(f.at.replace(" ", "T"));
    if (Number.isFinite(parsed)) max = Math.max(max, parsed);
  }
  return max;
}

function parseOnceMs(raw: string, tz: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const iso = s.includes("T") ? s : s.replace(" ", "T");
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) return parsed;
  const parts = zonedDateParts(new Date(), tz);
  void parts;
  return null;
}

export type ScheduleDueKind = "cron" | "interval" | "once";

export interface ScheduleDueResult {
  due: boolean;
  kind?: ScheduleDueKind;
  /** Per-job dedupe key for cron (one fire per wall minute). */
  minuteKey?: string;
}

/**
 * Whether `job` should start a new fire at `now`.
 * `firedMinuteKeyByJob` stores the last cron minute key already triggered per job id.
 */
export function evaluateScheduledJobDue(
  job: PersistedScheduledJob,
  now: Date,
  firedMinuteKeyByJob: ReadonlyMap<string, string>,
): ScheduleDueResult {
  if (job.enabled === false) return { due: false };
  if (hasRunningFire(job.fires)) return { due: false };

  const tz = job.tz?.trim() || "Asia/Shanghai";
  const parts = zonedDateParts(now, tz);
  const sched = schedRecord(job);
  const from = typeof sched.from === "string" ? sched.from.trim() : "";
  const until = typeof sched.until === "string" ? sched.until.trim() : "";
  if (!ymdInRange(parts, from, until)) return { due: false };

  const cron = job.cron.trim();

  if (cron === "一次") {
    if ((job.fires ?? []).length > 0) return { due: false };
    const onceRaw = typeof sched.once === "string" ? sched.once : "";
    const onceMs = parseOnceMs(onceRaw, tz);
    if (onceMs === null) return { due: false };
    if (now.getTime() >= onceMs) return { due: true, kind: "once" };
    return { due: false };
  }

  const intervalMatch = /^interval\s+(\d+)s$/i.exec(cron);
  if (intervalMatch) {
    const sec = Number(intervalMatch[1]);
    if (!Number.isFinite(sec) || sec < 60) return { due: false };
    const last = lastFireMs(job.fires);
    const anchor = last > 0 ? last : job.createdAtMs ?? 0;
    if (anchor <= 0) return { due: true, kind: "interval" };
    if (now.getTime() - anchor >= sec * 1000) return { due: true, kind: "interval" };
    return { due: false };
  }

  if (!cronMatches(cron, parts)) return { due: false };
  const minuteKey = cronMinuteKey(parts);
  if (firedMinuteKeyByJob.get(job.id) === minuteKey) return { due: false };
  return { due: true, kind: "cron", minuteKey };
}

const MAX_NEXT_MINUTES = 60 * 24 * 366;

/** Next wall time this cron fires strictly after `after` (job timezone). */
export function nextCronFireAfter(cron: string, after: Date, timeZone: string): Date | null {
  let probe = new Date(after.getTime());
  probe = new Date(probe.getTime() - (probe.getTime() % 60_000) + 60_000);
  for (let i = 0; i < MAX_NEXT_MINUTES; i++) {
    const parts = zonedDateParts(probe, timeZone);
    if (cronMatches(cron, parts)) return probe;
    probe = new Date(probe.getTime() + 60_000);
  }
  return null;
}

export function formatNextTriggerLabel(job: PersistedScheduledJob, now = new Date()): string {
  const tz = job.tz?.trim() || "Asia/Shanghai";
  const sched = schedRecord(job);
  const from = typeof sched.from === "string" ? sched.from.trim() : "";
  const until = typeof sched.until === "string" ? sched.until.trim() : "";
  const cron = job.cron.trim();
  const pad = (n: number) => String(n).padStart(2, "0");

  if (cron === "一次") {
    const onceRaw = typeof sched.once === "string" ? sched.once.trim() : "";
    if (!onceRaw) return "—";
    return onceRaw.replace("T", " ").slice(0, 16);
  }

  const intervalMatch = /^interval\s+(\d+)s$/i.exec(cron);
  if (intervalMatch) {
    const sec = Number(intervalMatch[1]);
    if (!Number.isFinite(sec) || sec < 60) return "—";
    const last = lastFireMs(job.fires);
    const anchor = last > 0 ? last : job.createdAtMs ?? now.getTime();
    const nextMs = anchor + sec * 1000;
    const parts = zonedDateParts(new Date(nextMs), tz);
    return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`;
  }

  let probe = now;
  for (let attempt = 0; attempt < 14; attempt++) {
    const next = nextCronFireAfter(cron, probe, tz);
    if (!next) return "—";
    const parts = zonedDateParts(next, tz);
    const ymd = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
    if (from && ymd < from) {
      probe = new Date(next.getTime() + 60_000);
      continue;
    }
    if (until && ymd > until) return "—";
    return `${ymd} ${pad(parts.hour)}:${pad(parts.minute)}`;
  }
  return "—";
}

export function formatFireTimestamp(now: Date, timeZone: string): string {
  const p = zonedDateParts(now, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const sec = new Intl.DateTimeFormat("en-US", {
    timeZone,
    second: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(now)
    .find((x) => x.type === "second")?.value;
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${sec ?? "00"}`;
}

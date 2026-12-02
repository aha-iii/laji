// `userData/scheduled-jobs.json`: the task list the automation page edits.
// Host SQLite is the later store; this file is what survives a desktop restart until then.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import {
  parseScheduledJobsFile,
  serializeScheduledJobsFile,
  type PersistedScheduledFire,
  type PersistedScheduledJob,
} from "../shared/scheduled-jobs";

export class ScheduledJobsStore {
  private jobs: PersistedScheduledJob[] | null;
  private readonly pinned = new Set<string>();

  constructor(
    private readonly file: string,
    private readonly log: Logger,
  ) {
    this.jobs = parseScheduledJobsFile(readIfExists(file, log));
  }

  /** `null` when no file has been written yet. */
  list(): PersistedScheduledJob[] | null {
    return this.jobs === null ? null : this.jobs.slice();
  }

  /** Run ids that must stay off the workspace sidebar. Pinned ids cover the gap before the next save. */
  hiddenRunIds(): ReadonlySet<string> {
    const ids = new Set(this.pinned);
    for (const job of this.jobs ?? []) {
      for (const fire of job.fires ?? []) {
        if (fire.runId.trim() !== "") ids.add(fire.runId);
      }
    }
    return ids;
  }

  pinRun(runId: string): void {
    const id = runId.trim();
    if (id !== "") this.pinned.add(id);
  }

  save(jobs: PersistedScheduledJob[]): void {
    this.jobs = mergeScheduledJobRows(this.jobs ?? [], jobs);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, serializeScheduledJobsFile(this.jobs), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.log.error(`scheduled-jobs.json write failed: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
  }

  hasRunningFire(jobId: string): boolean {
    const job = this.jobs?.find((j) => j.id === jobId);
    return Boolean(job?.fires?.some((f) => f.status === "running"));
  }

  /** Append a `running` fire row and persist (cron / interval / once trigger). */
  beginScheduledFire(
    jobId: string,
    at: string,
  ): { job: PersistedScheduledJob; fire: PersistedScheduledFire } | null {
    if (!this.jobs) return null;
    const idx = this.jobs.findIndex((j) => j.id === jobId);
    if (idx < 0) return null;
    const now = Date.now();
    const fire: PersistedScheduledFire = {
      id: `f-${now}`,
      at,
      status: "running",
      label: "",
      duration: "—",
      note: "",
      runId: "",
    };
    const prev = this.jobs[idx]!;
    const job: PersistedScheduledJob = {
      ...prev,
      last: at,
      fires: [fire, ...(prev.fires ?? [])],
    };
    const next = this.jobs.slice();
    next[idx] = job;
    this.save(next);
    return { job, fire };
  }

  attachRunToFire(jobId: string, fireId: string, runId: string): boolean {
    if (!this.jobs) return false;
    const id = runId.trim();
    const fid = fireId.trim();
    if (id === "" || fid === "") return false;
    const idx = this.jobs.findIndex((j) => j.id === jobId);
    if (idx < 0) return false;
    const job = this.jobs[idx]!;
    let touched = false;
    const fires = (job.fires ?? []).map((f) => {
      if (f.id !== fid) return f;
      touched = true;
      return { ...f, runId: id };
    });
    if (!touched) return false;
    const next = this.jobs.slice();
    next[idx] = { ...job, fires };
    this.save(next);
    this.pinned.add(id);
    return true;
  }

  failScheduledFire(jobId: string, fireId: string, note: string): boolean {
    return this.patchFire(jobId, fireId, {
      status: "fail",
      label: "",
      duration: "—",
      note: note.trim(),
    });
  }

  /** Bind CreateRun id to the newest `running` fire for this job (cron/manual). */
  attachRunToLatestRunningFire(jobId: string, runId: string): boolean {
    if (!this.jobs) return false;
    const id = runId.trim();
    if (id === "") return false;
    const idx = this.jobs.findIndex((j) => j.id === jobId);
    if (idx < 0) return false;
    const job = this.jobs[idx]!;
    const fires = job.fires ?? [];
    let targetIdx = fires.findIndex((f) => f.status === "running" && f.runId.trim() === "");
    if (targetIdx < 0) {
      targetIdx = fires.findIndex((f) => f.status === "running");
    }
    if (targetIdx < 0) return false;
    const fire = fires[targetIdx]!;
    if (fire.runId.trim() === id) return false;
    const nextFires = fires.slice();
    nextFires[targetIdx] = { ...fire, runId: id };
    const next = this.jobs.slice();
    next[idx] = { ...job, fires: nextFires };
    this.save(next);
    this.pinned.add(id);
    return true;
  }

  /** Mark newest `running` fire for a job failed (CreateRun error, etc.). */
  failLatestRunningFire(jobId: string, note: string): boolean {
    if (!this.jobs) return false;
    const idx = this.jobs.findIndex((j) => j.id === jobId);
    if (idx < 0) return false;
    const job = this.jobs[idx]!;
    const fires = job.fires ?? [];
    const targetIdx = fires.findIndex((f) => f.status === "running");
    if (targetIdx < 0) return false;
    const fire = fires[targetIdx]!;
    const nextFires = fires.slice();
    nextFires[targetIdx] = {
      ...fire,
      status: "fail",
      label: "",
      duration: "—",
      note: note.trim(),
    };
    const next = this.jobs.slice();
    next[idx] = { ...job, fires: nextFires };
    this.save(next);
    return true;
  }

  /** App quit while fires still `running` (daemon may still finish; log reflects UI shutdown). */
  markRunningFiresInterrupted(note: string): boolean {
    if (!this.jobs?.length) return false;
    const key = note.trim();
    let dirty = false;
    const next = this.jobs.map((job) => {
      let touched = false;
      const fires = (job.fires ?? []).map((f) => {
        if (f.status !== "running") return f;
        touched = true;
        return { ...f, status: "fail" as const, label: "", duration: "—", note: key };
      });
      if (!touched) return job;
      dirty = true;
      return { ...job, fires };
    });
    if (dirty) this.save(next);
    return dirty;
  }

  patchFire(
    jobId: string,
    fireId: string,
    patch: Partial<Pick<PersistedScheduledFire, "status" | "label" | "duration" | "note" | "runId">>,
  ): boolean {
    if (!this.jobs) return false;
    const idx = this.jobs.findIndex((j) => j.id === jobId);
    if (idx < 0) return false;
    const job = this.jobs[idx]!;
    let touched = false;
    const fires = (job.fires ?? []).map((f) => {
      if (f.id !== fireId) return f;
      touched = true;
      return { ...f, ...patch };
    });
    if (!touched) return false;
    const next = this.jobs.slice();
    next[idx] = { ...job, fires };
    this.save(next);
    return true;
  }
}

/** Union fire rows by id so main-process cron writes are not wiped by renderer autosave. */
function mergeScheduledJobRows(
  prev: PersistedScheduledJob[],
  incoming: PersistedScheduledJob[],
): PersistedScheduledJob[] {
  const prevById = new Map(prev.map((j) => [j.id, j]));
  return incoming.map((job) => {
    const old = prevById.get(job.id);
    if (!old?.fires?.length) return job;
    const byId = new Map<string, PersistedScheduledFire>();
    for (const f of old.fires) byId.set(f.id, f);
    for (const f of job.fires ?? []) {
      const existing = byId.get(f.id);
      if (!existing) {
        byId.set(f.id, f);
        continue;
      }
      const preferIncoming =
        (f.runId.trim() !== "" && existing.runId.trim() === "") ||
        (existing.status === "running" && f.status !== "running") ||
        (f.status !== "running" && existing.status === "running" && f.runId.trim() !== "");
      byId.set(f.id, preferIncoming ? { ...existing, ...f } : { ...f, ...existing });
    }
    for (const f of old.fires) {
      if (!(job.fires ?? []).some((x) => x.id === f.id)) byId.set(f.id, f);
    }
    const merged = [...byId.values()].sort((a, b) => fireSortKey(b) - fireSortKey(a));
    return { ...job, fires: merged };
  });
}

function fireSortKey(f: PersistedScheduledFire): number {
  const m = /^f-(\d+)$/.exec(f.id);
  if (m) return Number(m[1]);
  const parsed = Date.parse(f.at.replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : 0;
}

function readIfExists(file: string, log: Logger): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`scheduled-jobs.json unreadable (${e instanceof Error ? e.message : String(e)})`);
    }
    return null;
  }
}

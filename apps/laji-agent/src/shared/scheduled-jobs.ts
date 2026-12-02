// Desktop copy of automated tasks until host SQLite (`scheduled_jobs`) is wired.
// File: `userData/scheduled-jobs.json`. The renderer never touches the path.

export interface PersistedScheduledJob {
  id: string;
  title: string;
  workspace: string;
  workspacePath: string;
  schedule: string;
  cron: string;
  tz: string;
  mode: string;
  next: string;
  last: string;
  enabled: boolean;
  prompt: string;
  /** Unix ms when the job row was created; older files may omit (inferred from `job-<ts>` id). */
  createdAtMs?: number;
  sched: object;
  pick: object;
  /** One row per manual or scheduled trigger. `runId` is omitted from the workspace sidebar. */
  fires: PersistedScheduledFire[];
}

export interface PersistedScheduledFire {
  id: string;
  at: string;
  status: "success" | "skip" | "fail" | "running";
  label: string;
  duration: string;
  note: string;
  runId: string;
}

function isJob(value: unknown): value is PersistedScheduledJob {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    row.id.trim() !== "" &&
    typeof row.title === "string" &&
    typeof row.prompt === "string" &&
    typeof row.schedule === "string" &&
    typeof row.enabled === "boolean" &&
    row.sched !== null &&
    typeof row.sched === "object" &&
    !Array.isArray(row.sched) &&
    row.pick !== null &&
    typeof row.pick === "object" &&
    !Array.isArray(row.pick)
  );
}

export function inferScheduledJobCreatedAtMs(id: string, createdAtMs?: number): number {
  if (typeof createdAtMs === "number" && Number.isFinite(createdAtMs) && createdAtMs > 0) {
    return createdAtMs;
  }
  const m = /^job-(\d{10,})$/.exec(id.trim());
  if (m) return Number(m[1]);
  return 0;
}

function normalize(row: PersistedScheduledJob): PersistedScheduledJob {
  const createdAtMs = inferScheduledJobCreatedAtMs(row.id, row.createdAtMs);
  return {
    ...row,
    createdAtMs,
    workspace: typeof row.workspace === "string" ? row.workspace : "",
    workspacePath: typeof row.workspacePath === "string" ? row.workspacePath : "",
    cron: typeof row.cron === "string" ? row.cron : "",
    tz: typeof row.tz === "string" ? row.tz : "Asia/Shanghai",
    mode: typeof row.mode === "string" ? row.mode : "",
    next: typeof row.next === "string" ? row.next : "",
    last: typeof row.last === "string" ? row.last : "",
    fires: normalizeFires(row.fires),
    pick: normalizePersistedPick(row.pick),
  };
}

function normalizePersistedPick(raw: unknown): object {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      mode: "auto",
      skills: [],
      connectors: [],
      expertIds: [],
      modelId: "",
      sandboxScope: "workspace",
      attachmentPaths: [],
      memoryPolicy: "inherit",
    };
  }
  const o = raw as Record<string, unknown>;
  const sandboxRaw = o.sandboxScope;
  const sandboxScope =
    sandboxRaw === "workspace" || sandboxRaw === "read_only" || sandboxRaw === "unrestricted"
      ? sandboxRaw
      : "workspace";
  const memoryRaw = o.memoryPolicy;
  const memoryPolicy =
    memoryRaw === "inherit" || memoryRaw === "write_only" || memoryRaw === "off" ? memoryRaw : "inherit";
  return {
    mode: typeof o.mode === "string" ? o.mode : "auto",
    skills: Array.isArray(o.skills) ? o.skills.filter((s): s is string => typeof s === "string") : [],
    connectors: Array.isArray(o.connectors) ? o.connectors.filter((s): s is string => typeof s === "string") : [],
    expertIds: Array.isArray(o.expertIds) ? o.expertIds.filter((s): s is string => typeof s === "string") : [],
    modelId: typeof o.modelId === "string" ? o.modelId : "",
    sandboxScope,
    attachmentPaths: Array.isArray(o.attachmentPaths)
      ? o.attachmentPaths.filter((s): s is string => typeof s === "string")
      : [],
    memoryPolicy,
  };
}

function normalizeFires(value: unknown): PersistedScheduledFire[] {
  if (!Array.isArray(value)) return [];
  const fires: PersistedScheduledFire[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id.trim() === "") continue;
    const status = row.status === "success" || row.status === "skip" || row.status === "fail" || row.status === "running"
      ? row.status
      : "fail";
    fires.push({
      id: row.id,
      at: typeof row.at === "string" ? row.at : "",
      status,
      label: typeof row.label === "string" ? row.label : "",
      duration: typeof row.duration === "string" ? row.duration : "",
      note: typeof row.note === "string" ? row.note : "",
      runId: typeof row.runId === "string" ? row.runId : "",
    });
  }
  return fires;
}

/** `null` means the file is absent. Malformed JSON yields an empty list, not the sample jobs. */
export function parseScheduledJobsFile(text: string | null): PersistedScheduledJob[] | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    const jobs = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { jobs?: unknown }).jobs
      : null;
    if (!Array.isArray(jobs)) return [];
    return jobs.filter(isJob).map(normalize);
  } catch {
    return [];
  }
}

export function serializeScheduledJobsFile(jobs: PersistedScheduledJob[]): string {
  return `${JSON.stringify({ version: 1, jobs }, null, 2)}\n`;
}

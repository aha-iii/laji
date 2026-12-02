// Local usage ledger: one entry per run that reported `RunMetrics`, aggregated
// by local day or by model for the Usage page. It is the fallback when the
// daemon has no `GetUsage` RPC and the persisted form of `userData/usage.json`
// (main/usage-store.ts does the I/O). Pure functions only.

export const USAGE_FILE_VERSION = 1;
/** Entries kept in the ledger; the oldest are dropped past this (≈ a year of heavy use). */
export const USAGE_MAX_ENTRIES = 20_000;

export interface UsageEntry {
  runId: string;
  workspaceRoot: string;
  /** `provider/model_id` as shown in the run header; "" when the daemon default was used and no profile was reported. */
  model: string;
  /** Unix ms when the metrics arrived. */
  tsMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsdMicros: number;
  modelCalls: number;
}

export interface UsageLedger {
  version: number;
  entries: UsageEntry[];
}

export const EMPTY_LEDGER: UsageLedger = { version: USAGE_FILE_VERSION, entries: [] };

export type UsageGroupBy = "day" | "model";

/** One row of the Usage page; the same shape is produced from `GetUsage` rows and from the local ledger. */
export interface UsageRowView {
  key: string;
  /** `provider/model_id` (model grouping) or the models seen that day (day grouping, comma-joined). */
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsdMicros: number;
  calls: number;
  runs: number;
  firstTsMs: number;
  lastTsMs: number;
}

export interface UsageReport {
  /** `daemon` = GetUsage rows; `local` = this ledger (daemon predates the RPC or is unreachable). */
  source: "daemon" | "local";
  groupBy: UsageGroupBy;
  rows: UsageRowView[];
  totals: UsageRowView;
  /** Why the daemon source was not used (local only). */
  fallbackReason: string | null;
}

/** Parse `usage.json` text; unknown layouts yield an empty ledger (the file is a cache, never authoritative). */
export function parseLedger(text: string | null): UsageLedger {
  if (text === null || text.trim() === "") return { ...EMPTY_LEDGER, entries: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ...EMPTY_LEDGER, entries: [] };
  }
  if (raw === null || typeof raw !== "object" || (raw as { version?: unknown }).version !== USAGE_FILE_VERSION) return { ...EMPTY_LEDGER, entries: [] };
  const list = (raw as { entries?: unknown }).entries;
  const entries: UsageEntry[] = Array.isArray(list)
    ? list
        .filter((e): e is Record<string, unknown> => e !== null && typeof e === "object")
        .filter((e) => typeof e.runId === "string" && e.runId !== "")
        .map((e) => ({
          runId: e.runId as string,
          workspaceRoot: str(e.workspaceRoot),
          model: str(e.model),
          tsMs: num(e.tsMs),
          inputTokens: num(e.inputTokens),
          outputTokens: num(e.outputTokens),
          cacheReadTokens: num(e.cacheReadTokens),
          costUsdMicros: num(e.costUsdMicros),
          modelCalls: num(e.modelCalls),
        }))
    : [];
  return { version: USAGE_FILE_VERSION, entries };
}

export function serializeLedger(ledger: UsageLedger): string {
  return JSON.stringify(ledger);
}

/**
 * Insert or replace the entry for `entry.runId` (a replayed run reports the
 * same metrics again; the ledger must not double count) and trim to the cap.
 */
export function recordUsage(ledger: UsageLedger, entry: UsageEntry): UsageLedger {
  const rest = ledger.entries.filter((e) => e.runId !== entry.runId);
  const entries = [...rest, entry];
  if (entries.length > USAGE_MAX_ENTRIES) entries.splice(0, entries.length - USAGE_MAX_ENTRIES);
  return { version: USAGE_FILE_VERSION, entries };
}

/** Local calendar day `YYYY-MM-DD` of a timestamp (the daemon groups by UTC day; the local page follows the user's clock). */
export function dayKey(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface UsageFilter {
  /** Empty = every workspace. */
  workspaceRoot: string;
  /** 0 = unbounded. */
  sinceMs: number;
  untilMs: number;
}

export function aggregateLedger(ledger: UsageLedger, groupBy: UsageGroupBy, filter: UsageFilter): UsageReport {
  const selected = ledger.entries.filter(
    (e) => (filter.workspaceRoot === "" || samePath(e.workspaceRoot, filter.workspaceRoot)) && (filter.sinceMs === 0 || e.tsMs >= filter.sinceMs) && (filter.untilMs === 0 || e.tsMs <= filter.untilMs),
  );
  const groups = new Map<string, { row: UsageRowView; models: Set<string> }>();
  for (const e of selected) {
    const key = groupBy === "day" ? dayKey(e.tsMs) : e.model || "(daemon default)";
    let g = groups.get(key);
    if (!g) {
      g = { row: emptyRow(key), models: new Set() };
      groups.set(key, g);
    }
    add(g.row, e);
    if (e.model !== "") g.models.add(e.model);
  }
  const rows = [...groups.values()]
    .map((g) => ({ ...g.row, model: groupBy === "model" ? g.row.key : [...g.models].sort().join(", ") }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const totals = emptyRow("");
  for (const e of selected) add(totals, e);
  return { source: "local", groupBy, rows, totals, fallbackReason: null };
}

export function emptyRow(key: string): UsageRowView {
  return { key, model: "", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsdMicros: 0, calls: 0, runs: 0, firstTsMs: 0, lastTsMs: 0 };
}

function add(row: UsageRowView, e: UsageEntry): void {
  row.inputTokens += e.inputTokens;
  row.outputTokens += e.outputTokens;
  row.cacheReadTokens += e.cacheReadTokens;
  row.costUsdMicros += e.costUsdMicros;
  row.calls += e.modelCalls;
  row.runs += 1;
  if (e.tsMs !== 0 && (row.firstTsMs === 0 || e.tsMs < row.firstTsMs)) row.firstTsMs = e.tsMs;
  if (e.tsMs > row.lastTsMs) row.lastTsMs = e.tsMs;
}

/** Trailing separators and Windows drive-letter case do not distinguish workspaces (same rule as run-list.ts). */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let s = p.replace(/[\\/]+$/, "").replace(/\\/g, "/");
    if (/^[a-zA-Z]:/.test(s)) s = s[0]!.toLowerCase() + s.slice(1);
    return s;
  };
  return norm(a) === norm(b);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

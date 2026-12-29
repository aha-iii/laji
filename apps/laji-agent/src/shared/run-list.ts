// Sidebar task list: `ListRuns` results across every workspace, grouped by
// workspace root, with a short title derived from the prompt.
//
// Multi-turn chat is one session (`parent_run_id` chain); the sidebar shows one
// row per session (WorkBuddy / Cursor style), not one row per user message.

import type { HistoryRun } from "@laji/client-core/shared/model";
import type { RunStatus, UiMode } from "@laji/client-core/shared/model";
import type { RunSummaryProto } from "@laji/client-core/shared/protocol";
import { runStatusFromProto } from "@laji/client-core/shared/events";
import { isSubagentKind, modeFromProto, modelLabelFromProto } from "@laji/client-core/shared/summary";

/** Title length in code points, as specified for the sidebar. */
export const RUN_TITLE_CHARS = 40;

const ACTIVE_STATUSES: ReadonlySet<RunStatus> = new Set(["executing", "created", "awaiting"]);

export interface RunListEntry extends HistoryRun {
  workspaceRoot: string;
  title: string;
  /** Latest turn in the same chat session; equals `runId` when the session has one turn. */
  latestRunId?: string;
  /** Latest turn's creation time; drives row order and sidebar relative-time label. */
  latestActivityAtMs?: number;
  /** User turns in the session; omitted when 1. */
  turnCount?: number;
  /** Ephemeral sidebar row before the first CreateRun (not stored in the daemon). */
  isDraft?: boolean;
  /** Set when run was created by a scheduled job; v1 hidden from workspace sidebar. */
  scheduleJobId?: string | null;
  /** 非空 = 这条会话是 fork 出来的副本，值为源会话的锚点 run id（侧栏据此标「分叉」）。 */
  forkFromRunId?: string | null;
  /** 会话内每一轮的用户 prompt（首条除外；命令面板按内容搜会话用）。 */
  turnPrompts?: string[];
}

/** Automated-task runs stay off the workspace task tree until product opts in (see scheduled-tasks spec). */
export function runsVisibleInWorkspaceSidebar(runs: readonly RunListEntry[]): RunListEntry[] {
  return runs.filter((r) => !r.scheduleJobId);
}

/** Prefix for renderer-only draft rows shown in the sidebar task list. */
export const SIDEBAR_DRAFT_RUN_ID_PREFIX = "sidebar-draft:";

export function isSidebarDraftRunId(runId: string): boolean {
  return runId.startsWith(SIDEBAR_DRAFT_RUN_ID_PREFIX);
}

/** Blank composer row inserted at the top of the current workspace in the sidebar. */
export function makeSidebarDraftEntry(workspaceRoot: string, draftId: string, title: string): RunListEntry {
  const now = Date.now();
  return {
    runId: draftId,
    workspaceRoot,
    prompt: title,
    title,
    status: "created",
    createdAtMs: now,
    latestActivityAtMs: now,
    parentRunId: null,
    mode: null,
    modelId: null,
    subagent: false,
    isDraft: true,
  };
}

/** Stable sidebar task key: one row per chat session (workspace + session root run). */
export function sessionTaskKey(run: Pick<RunListEntry, "workspaceRoot" | "runId">): string {
  return `${normalizePath(run.workspaceRoot)}\0${run.runId}`;
}

/** Hide tasks the user removed from the sidebar (daemon records are kept). */
export function filterDismissedTasks(runs: readonly RunListEntry[], dismissed: ReadonlySet<string>): RunListEntry[] {
  if (dismissed.size === 0) return [...runs];
  return runs.filter((r) => !dismissed.has(sessionTaskKey(r)));
}

/**
 * Session roots referenced by `parent_run_id` but missing from a truncated ListRuns
 * page — fetch these with GetRun before building sidebar rows.
 */
export function missingSessionRootIds(runs: readonly RunListEntry[]): string[] {
  const roots = rootRuns(runs);
  const byId = new Map(roots.map((r) => [r.runId, r]));
  const missing = new Set<string>();
  for (const run of roots) {
    const sessionRoot = resolveSessionRoot(run.runId, run.parentRunId, byId);
    if (!byId.has(sessionRoot)) missing.add(sessionRoot);
  }
  return [...missing];
}

/** Merge extra GetRun rows into a ListRuns snapshot (newest first). */
export function mergeRunListEntries(primary: readonly RunListEntry[], extra: readonly RunListEntry[]): RunListEntry[] {
  const byId = new Map(primary.map((r) => [r.runId, r]));
  for (const r of extra) {
    if (!byId.has(r.runId)) byId.set(r.runId, r);
  }
  return [...byId.values()].sort((a, b) => b.createdAtMs - a.createdAtMs);
}

/** Sub-agent runs belong to their parent's timeline, not the task list. */
export function rootRuns(runs: readonly RunListEntry[]): RunListEntry[] {
  return runs.filter((r) => !r.subagent);
}

/** Walk `parent_run_id` to the session root (first turn). */
export function resolveSessionRoot(
  runId: string,
  parentRunId: string | null,
  byId: ReadonlyMap<string, RunListEntry>,
): string {
  if (!parentRunId) return runId;
  let id = parentRunId;
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    const parent = byId.get(id);
    if (!parent) return id;
    if (!parent.parentRunId) return parent.runId;
    id = parent.parentRunId;
  }
  return runId;
}

/** Ordered turns in a session (root → all follow-ups and parallel branches, by time). */
export function collectSessionChain(sessionRootRunId: string, runs: readonly RunListEntry[]): RunListEntry[] {
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const root = byId.get(sessionRootRunId);
  const chain: RunListEntry[] = root ? [root] : [];
  const seen = new Set<string>(root ? [sessionRootRunId] : []);
  const queue: string[] = root ? [sessionRootRunId] : [];
  // ListRuns may truncate the root row while follow-ups / parallel branches remain.
  if (!root) {
    for (const run of runs) {
      if (run.subagent) continue;
      if (resolveSessionRoot(run.runId, run.parentRunId, byId) !== sessionRootRunId) continue;
      if (seen.has(run.runId)) continue;
      seen.add(run.runId);
      chain.push(run);
      queue.push(run.runId);
    }
  }
  if (chain.length === 0) return [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = runs
      .filter((r) => r.parentRunId === current && !r.subagent)
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
    for (const child of children) {
      if (seen.has(child.runId)) continue;
      seen.add(child.runId);
      chain.push(child);
      queue.push(child.runId);
    }
  }
  chain.sort((a, b) => a.createdAtMs - b.createdAtMs);
  const rootEntry = byId.get(sessionRootRunId);
  if (rootEntry) {
    return [rootEntry, ...chain.filter((r) => r.runId !== sessionRootRunId)];
  }
  return chain;
}

/**
 * 会话行的「活动时间」= 组内最新一轮 run 的创建时间。行顺序、相对时间标签、
 * 命令面板的会话区都用它，续聊会把自己所在会话抬到最上面。
 */
function activityMs(r: RunListEntry): number {
  return r.latestActivityAtMs ?? r.createdAtMs;
}

/** One sidebar row per chat session; title and `runId` come from the first turn. */
export function sessionTaskRuns(
  runs: readonly RunListEntry[],
  taskTitlesByPath: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
  emptyTitle = "",
): RunListEntry[] {
  const titles = new Map(Object.entries(taskTitlesByPath).map(([root, map]) => [workspaceKey(root), map]));
  const drafts = runs.filter((r) => r.isDraft);
  const persisted = runs.filter((r) => !r.isDraft);
  const roots = rootRuns(persisted);
  const byId = new Map(roots.map((r) => [r.runId, r]));
  const groups = new Map<string, RunListEntry[]>();

  for (const run of roots) {
    const sessionRoot = resolveSessionRoot(run.runId, run.parentRunId, byId);
    // Same canonical form as `sessionTaskKey` / `buildWorkspaceTaskTree`; grouping
    // on the raw root would split one session into two rows whenever the path
    // spelling differs.
    const key = `${normalizePath(run.workspaceRoot)}\0${sessionRoot}`;
    const list = groups.get(key);
    if (list) list.push(run);
    else groups.set(key, [run]);
  }

  const result: RunListEntry[] = [];
  for (const [key, members] of groups) {
    members.sort((a, b) => a.createdAtMs - b.createdAtMs);
    const sessionRootId = key.split("\0")[1] ?? members[0]!.runId;
    const rootRow = members.find((r) => r.runId === sessionRootId);
    const anchor =
      rootRow ??
      members.find((r) => !r.parentRunId) ??
      members.find((r) => r.parentRunId === sessionRootId) ??
      members[0]!;
    const titleRow = rootRow ?? anchor;
    // 支持幂等再聚合（App → Sidebar → buildWorkspaceTaskTree 会串联调用 sessionTaskRuns）：
    // 已聚合行带着 latestActivityAtMs / latestRunId / turnCount / turnPrompts，再进一次不能用
    // 首轮的 createdAtMs / runId 把它们覆盖掉。
    let latest = members[0]!;
    for (const m of members) {
      if (activityMs(m) >= activityMs(latest)) latest = m;
    }
    const active = members.find((r) => ACTIVE_STATUSES.has(r.status));
    const totalTurns = members.reduce((sum, m) => sum + (m.turnCount ?? 1), 0);
    const turnPrompts = members.flatMap((m) =>
      m.turnPrompts && m.turnPrompts.length > 0 ? m.turnPrompts : m.prompt !== "" ? [m.prompt] : [],
    );
    result.push({
      ...anchor,
      runId: sessionRootId,
      prompt: titleRow.prompt,
      // App、侧栏、空间树会重复聚合。保留已解析的标题，原始 prompt 仍用于搜索和对话。
      title: titles.get(workspaceKey(anchor.workspaceRoot))?.[sessionRootId]?.trim()
        || titleRow.title || runTitle(titleRow.prompt) || emptyTitle,
      // 行的身份与标题来自首轮，但排序看最新一轮（见 `activityMs`）。
      createdAtMs: rootRow?.createdAtMs ?? anchor.createdAtMs,
      latestActivityAtMs: activityMs(latest),
      status: active?.status ?? latest.status,
      latestRunId: latest.latestRunId ?? latest.runId,
      turnCount: totalTurns > 1 ? totalTurns : undefined,
      forkFromRunId: titleRow.forkFromRunId ?? anchor.forkFromRunId ?? null,
      turnPrompts,
    });
  }

  result.sort((a, b) => activityMs(b) - activityMs(a) || b.createdAtMs - a.createdAtMs);
  return [...drafts, ...result];
}

export interface RunGroup {
  workspaceRoot: string;
  runs: RunListEntry[];
}

/** Sidebar space tree node: one workspace with its session tasks nested underneath. */
export interface WorkspaceTaskNode {
  path: string;
  name: string;
  kind: "workbench" | "folder";
  runs: RunListEntry[];
  /** False when the workspace only appears because it still has runs but was removed from recents. */
  inRecents: boolean;
}

/**
 * Merge `recent` workspaces with any workspace that still has runs.
 * Order follows the persisted recents list (manual drag order); orphans append at the end.
 * Within one workspace, `pinnedByPath` session roots come first; the rest stay newest-first.
 */
export function buildWorkspaceTaskTree(
  recent: readonly { path: string; name: string; kind?: "workbench" | "folder" }[],
  runs: readonly RunListEntry[],
  pinnedByPath: Readonly<Record<string, readonly string[]>> = {},
): WorkspaceTaskNode[] {
  const sessions = sessionTaskRuns(runs);
  const pinnedByKey = new Map<string, ReadonlySet<string>>();
  for (const [path, ids] of Object.entries(pinnedByPath)) {
    if (ids.length > 0) pinnedByKey.set(normalizePath(path), new Set(ids));
  }
  const runMap = new Map<string, RunListEntry[]>();
  for (const r of sessions) {
    const key = normalizePath(r.workspaceRoot);
    const list = runMap.get(key);
    if (list) list.push(r);
    else runMap.set(key, [r]);
  }
  for (const [key, list] of runMap) {
    const pinned = pinnedByKey.get(key);
    list.sort((a, b) => {
      if (pinned) {
        const ap = pinned.has(a.runId) ? 0 : 1;
        const bp = pinned.has(b.runId) ? 0 : 1;
        if (ap !== bp) return ap - bp;
      }
      return activityMs(b) - activityMs(a) || b.createdAtMs - a.createdAtMs;
    });
  }

  const seen = new Set<string>();
  const nodes: WorkspaceTaskNode[] = [];

  const pushNode = (path: string, name: string, kind: "workbench" | "folder", inRecents: boolean) => {
    const key = normalizePath(path);
    if (seen.has(key)) return;
    seen.add(key);
    nodes.push({ path, name, kind, runs: runMap.get(key) ?? [], inRecents });
  };

  for (const ws of recent) {
    pushNode(ws.path, ws.name, ws.kind ?? "folder", true);
  }

  const orphanKeys = [...runMap.keys()].filter((k) => !seen.has(k));
  const headActivity = (key: string) => {
    const head = runMap.get(key)?.[0];
    return head ? activityMs(head) : 0;
  };
  orphanKeys.sort((a, b) => headActivity(b) - headActivity(a));
  for (const key of orphanKeys) {
    const list = runMap.get(key)!;
    const root = list[0]!.workspaceRoot;
    pushNode(root, workspaceDisplayName(root), "folder", false);
  }

  return nodes;
}

/**
 * Spaces with no tasks stay behind the sidebar "More" row.
 * The pinned Workbench and the workspace that is open stay visible.
 */
export function sidebarSpaceStaysVisible(
  space: { path: string; kind: string; runs: readonly unknown[] },
  currentPath: string | null,
): boolean {
  if (space.kind === "workbench") return true;
  if (currentPath !== null && sameWorkspace(space.path, currentPath)) return true;
  return space.runs.length > 0;
}

function workspaceDisplayName(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

export function runTitle(prompt: string): string {
  const single = prompt.replace(/\s+/g, " ").trim();
  const chars = Array.from(single);
  if (chars.length <= RUN_TITLE_CHARS) return single;
  return `${chars.slice(0, RUN_TITLE_CHARS).join("")}…`;
}

export function toRunListEntry(r: RunSummaryProto): RunListEntry {
  return {
    runId: r.run_id,
    prompt: r.user_prompt,
    title: runTitle(r.user_prompt),
    status: runStatusFromProto(r.status),
    createdAtMs: Number(r.created_at_ms) || 0,
    parentRunId: r.parent_run_id || null,
    mode: modeFromProto(r.approval_mode) as UiMode | null,
    modelId: modelLabelFromProto(r.model),
    subagent: isSubagentKind(r.kind),
    workspaceRoot: r.workspace_root,
    forkFromRunId: r.fork_from_run_id || null,
    ...(r.schedule_job_id?.trim() ? { scheduleJobId: r.schedule_job_id.trim() } : {}),
  };
}

/** Group by workspace; the `current` workspace comes first, others by most recent run. Runs inside a group are newest first. */
export function groupRunsByWorkspace(runs: readonly RunListEntry[], current: string | null): RunGroup[] {
  const map = new Map<string, RunListEntry[]>();
  for (const r of runs) {
    const list = map.get(r.workspaceRoot);
    if (list) list.push(r);
    else map.set(r.workspaceRoot, [r]);
  }
  const groups: RunGroup[] = [];
  for (const [workspaceRoot, list] of map) {
    list.sort((a, b) => b.createdAtMs - a.createdAtMs);
    groups.push({ workspaceRoot, runs: list });
  }
  groups.sort((a, b) => {
    const ac = current !== null && sameWorkspace(a.workspaceRoot, current);
    const bc = current !== null && sameWorkspace(b.workspaceRoot, current);
    if (ac !== bc) return ac ? -1 : 1;
    return (b.runs[0]?.createdAtMs ?? 0) - (a.runs[0]?.createdAtMs ?? 0);
  });
  return groups;
}

/** Path equality tolerant to trailing separators and Windows drive-letter case; the daemon returns canonical roots. */
export function sameWorkspace(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}

/** Session JSON is keyed by `recentWorkspaces[].path`; daemon run roots may differ in casing — resolve before read/write. */
export function resolveWorkspaceSessionPath(
  recent: ReadonlyArray<{ path: string }>,
  path: string,
): string {
  for (const w of recent) {
    if (sameWorkspace(w.path, path)) return w.path;
  }
  return path;
}

/**
 * Canonical form used whenever a workspace root is embedded in a cache key.
 * Key builders must not interpolate the raw root: the daemon reports
 * `d:/proj` while a user-picked path arrives as `D:\proj\`, and the two would
 * otherwise produce distinct keys for one session (`sameWorkspace` treats them
 * as equal, so every lookup comparing the two disagrees with the Map).
 *
 * In-memory / Map keys only — never pass to `path.join` on disk (Windows `d:` breaks mkdir).
 * Timeline disk cache hashes this string; see `timeline-cache.ts`.
 */
export function workspaceKey(p: string): string {
  return normalizePath(p);
}

function normalizePath(p: string): string {
  let s = p.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(s)) s = s[0]!.toLowerCase() + s.slice(1);
  return s;
}

/**
 * 归档的会话不再出现在任何侧栏列表里。默认侧栏把它们收在「已归档」分组（那里用 run 对象自己判断），
 * 其他皮肤只负责把它们挡在外面，免得同一会话在换皮肤后又冒回列表。
 */
export function isRunArchived(
  run: { runId: string; workspaceRoot: string },
  archivedByPath: Readonly<Record<string, readonly string[]>> | undefined,
): boolean {
  if (!archivedByPath) return false;
  for (const [root, ids] of Object.entries(archivedByPath)) {
    if (!sameWorkspace(root, run.workspaceRoot)) continue;
    return ids.includes(run.runId);
  }
  return false;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type RelativeTime = { unit: "now" } | { unit: "minutes" | "hours" | "days"; value: number } | { unit: "date"; ms: number };

/** Relative age bucket; the renderer turns it into a localised string. */
export function relativeTime(ms: number, nowMs: number): RelativeTime {
  if (ms <= 0) return { unit: "date", ms: 0 };
  const delta = Math.max(0, nowMs - ms);
  if (delta < MINUTE_MS) return { unit: "now" };
  if (delta < HOUR_MS) return { unit: "minutes", value: Math.floor(delta / MINUTE_MS) };
  if (delta < DAY_MS) return { unit: "hours", value: Math.floor(delta / HOUR_MS) };
  if (delta < 7 * DAY_MS) return { unit: "days", value: Math.floor(delta / DAY_MS) };
  return { unit: "date", ms };
}

/** Sidebar row label: custom rename wins, else prompt/title. */
export function sidebarTaskTitle(
  run: Pick<RunListEntry, "workspaceRoot" | "runId" | "prompt" | "title">,
  taskTitlesByPath: Readonly<Record<string, Readonly<Record<string, string>>>>,
): string {
  for (const [root, titles] of Object.entries(taskTitlesByPath)) {
    if (!sameWorkspace(root, run.workspaceRoot)) continue;
    const custom = titles[run.runId];
    if (custom?.trim()) return custom.trim();
    break;
  }
  return run.title || runTitle(run.prompt);
}

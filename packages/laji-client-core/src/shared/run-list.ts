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
  /** Last user turn time; sidebar age label only — does not affect row order. */
  latestActivityAtMs?: number;
  /** User turns in the session; omitted when 1. */
  turnCount?: number;
  /** Ephemeral sidebar row before the first CreateRun (not stored in the daemon). */
  isDraft?: boolean;
}

/** Prefix for renderer-only draft rows shown in the sidebar task list. */
export const SIDEBAR_DRAFT_RUN_ID_PREFIX = "sidebar-draft:";

/**
 * 「当前草稿（还没发过消息的新任务）」在跨进程工具选择文档里的规范键。
 *
 * 两端各自的草稿 id 都是本地生成的（Agent `sidebar-draft:<ts>`、Laji Code `__draft__`），
 * 永远对不上；而草稿在语义上就是「这个工作区的下一个新任务」，所以文档里统一成这一个键。
 * 已存在会话仍按 session root run id 同步 —— 那个 id 两端共有（同一个引擎）。
 *
 * 放在这里（而不是桥模块）是因为 webview 也要用它，而桥模块带 `node:fs`。
 */
export const DRAFT_TOOL_DEFAULTS_KEY = "__draft__";

export function isSidebarDraftRunId(runId: string): boolean {
  return runId.startsWith(SIDEBAR_DRAFT_RUN_ID_PREFIX);
}

export function makeDraftId(): string {
  return `${SIDEBAR_DRAFT_RUN_ID_PREFIX}${Date.now()}`;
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
  const keys = normalizeDismissedKeys(dismissed);
  return runs.filter((r) => !keys.has(sessionTaskKey(r)));
}

/**
 * 把持久化的「已关闭会话」键按当前规则重新归一。
 *
 * 旧版本只折叠盘符（`D:/X`），而工作区归一现在会折整个 Windows 路径（`d:/x`）；
 * 不重新归一的话，历史关闭过的会话会在改动后复活一次。入参是 `sessionTaskKey` 的形状
 * （`<归一工作区>\0<runId>`），无法解析的键原样保留。
 */
export function normalizeDismissedKeys(keys: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const key of keys) {
    const sep = key.indexOf("\0");
    if (sep < 0) {
      out.add(key);
      continue;
    }
    out.add(`${normalizePath(key.slice(0, sep))}\0${key.slice(sep + 1)}`);
  }
  return out;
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

/**
 * The only fields walking `parent_run_id` needs, so any run view (sidebar row or
timeline `RunView`) can be used as the lookup map.
 */
export type ParentChainLink = Pick<RunListEntry, "runId" | "parentRunId">;

/** Walk `parent_run_id` to the session root (first turn). */
export function resolveSessionRoot(
  runId: string,
  parentRunId: string | null,
  byId: ReadonlyMap<string, ParentChainLink>,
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

/**
 * Session row a timeline should highlight: the host's follow-up anchor (`parentRunId`) when it set
 * one, else the newest run — always walked to the session root.
 *
 * `parentRunId` is the *turn* a follow-up attaches to and every sidebar / strip row is a *session*
 * (`runId` = session root), so returning the anchor unchanged leaves multi-turn sessions with no
 * highlighted row at all. `runs` must carry the whole `parent_run_id` chain (the timeline does).
 */
export function activeSessionRunId(runs: readonly ParentChainLink[], parentRunId: string | null): string | null {
  const anchor = parentRunId ?? runs[runs.length - 1]?.runId ?? null;
  if (anchor === null) return null;
  const byId = new Map(runs.map((r) => [r.runId, r]));
  return resolveSessionRoot(anchor, byId.get(anchor)?.parentRunId ?? null, byId);
}

/** Ordered turns in a session (root → all follow-ups and parallel branches, by time). */
export function collectSessionChain(sessionRootRunId: string, runs: readonly RunListEntry[]): RunListEntry[] {
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const root = byId.get(sessionRootRunId);
  const chain: RunListEntry[] = root ? [root] : [];
  const seen = new Set<string>(root ? [sessionRootRunId] : []);
  const queue: string[] = root ? [sessionRootRunId] : [];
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

/** One sidebar row per chat session; title and `runId` come from the first turn. */
export function sessionTaskRuns(runs: readonly RunListEntry[]): RunListEntry[] {
  const drafts = runs.filter((r) => r.isDraft);
  const persisted = runs.filter((r) => !r.isDraft);
  const roots = rootRuns(persisted);
  const byId = new Map(roots.map((r) => [r.runId, r]));
  const groups = new Map<string, RunListEntry[]>();

  for (const run of roots) {
    const sessionRoot = resolveSessionRoot(run.runId, run.parentRunId, byId);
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
    const latest = members[members.length - 1]!;
    const active = members.find((r) => ACTIVE_STATUSES.has(r.status));
    result.push({
      ...anchor,
      runId: sessionRootId,
      prompt: titleRow.prompt,
      title: runTitle(titleRow.prompt),
      createdAtMs: rootRow?.createdAtMs ?? anchor.createdAtMs,
      latestActivityAtMs: latest.createdAtMs,
      status: active?.status ?? latest.status,
      latestRunId: latest.runId,
      turnCount: members.length > 1 ? members.length : undefined,
    });
  }

  result.sort((a, b) => b.createdAtMs - a.createdAtMs);
  return [...drafts, ...result];
}

export interface RunGroup {
  workspaceRoot: string;
  runs: RunListEntry[];
}

export interface WorkspaceTaskNode {
  path: string;
  name: string;
  kind: "workbench" | "folder";
  runs: RunListEntry[];
  inRecents: boolean;
}

export function buildWorkspaceTaskTree(
  recent: readonly { path: string; name: string; kind?: "workbench" | "folder" }[],
  runs: readonly RunListEntry[],
): WorkspaceTaskNode[] {
  const sessions = sessionTaskRuns(runs);
  const runMap = new Map<string, RunListEntry[]>();
  for (const r of sessions) {
    const key = normalizePath(r.workspaceRoot);
    const list = runMap.get(key);
    if (list) list.push(r);
    else runMap.set(key, [r]);
  }
  for (const list of runMap.values()) {
    list.sort((a, b) => b.createdAtMs - a.createdAtMs);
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
  orphanKeys.sort((a, b) => (runMap.get(b)?.[0]?.createdAtMs ?? 0) - (runMap.get(a)?.[0]?.createdAtMs ?? 0));
  for (const key of orphanKeys) {
    const list = runMap.get(key)!;
    const root = list[0]!.workspaceRoot;
    pushNode(root, workspaceDisplayName(root), "folder", false);
  }

  return nodes;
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
  };
}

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

export function sameWorkspace(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}

export function workspaceKey(p: string): string {
  return normalizePath(p);
}

function normalizePath(p: string): string {
  let s = p.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  // Windows 路径大小写不敏感：只用盘符折叠不够 —— `D:\\workspace\\waf` 与
  // `c:\\WORKSPACE\\WAF` 是同一个目录，但只小写盘符会让它们不等。VS Code 报告的文件夹
  // 大小写来自用户怎么打开的，Electron 侧来自系统/对话框，两边一旦不一致，会话列表（
  // 按工作区过滤）和工具选择桥就会“什么都看不到”。POSIX 保持大小写敏感。
  if (/^[a-zA-Z]:/.test(s)) s = s.toLowerCase();
  return s;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type RelativeTime = { unit: "now" } | { unit: "minutes" | "hours" | "days"; value: number } | { unit: "date"; ms: number };

export function relativeTime(ms: number, nowMs: number): RelativeTime {
  if (ms <= 0) return { unit: "date", ms: 0 };
  const delta = Math.max(0, nowMs - ms);
  if (delta < MINUTE_MS) return { unit: "now" };
  if (delta < HOUR_MS) return { unit: "minutes", value: Math.floor(delta / MINUTE_MS) };
  if (delta < DAY_MS) return { unit: "hours", value: Math.floor(delta / HOUR_MS) };
  if (delta < 7 * DAY_MS) return { unit: "days", value: Math.floor(delta / DAY_MS) };
  return { unit: "date", ms: ms };
}

import { describe, expect, it } from "vitest";

import type { RunSummaryProto } from "@laji/client-core/shared/protocol";

import {
  RUN_TITLE_CHARS,
  buildWorkspaceTaskTree,
  collectSessionChain,
  filterDismissedTasks,
  groupRunsByWorkspace,
  isSidebarDraftRunId,
  makeSidebarDraftEntry,
  mergeRunListEntries,
  missingSessionRootIds,
  relativeTime,
  resolveSessionRoot,
  rootRuns,
  runTitle,
  sameWorkspace,
  sessionTaskKey,
  sessionTaskRuns,
  sidebarTaskTitle,
  sidebarSpaceStaysVisible,
  toRunListEntry,
} from "../src/shared/run-list";
import type { RunListEntry } from "../src/shared/run-list";

function summary(over: Partial<RunSummaryProto>): RunSummaryProto {
  return {
    run_id: "r1",
    workspace_root: "/w/a",
    mode: "RUN_MODE_AGENT",
    status: "RUN_STATUS_COMPLETED",
    created_at_ms: "1000",
    updated_at_ms: "1000",
    user_prompt: "do the thing",
    parent_run_id: "",
    ...over,
  };
}

describe("runTitle", () => {
  it("collapses whitespace and truncates to the sidebar width", () => {
    expect(runTitle("  fix   the\nfailing test ")).toBe("fix the failing test");
    const long = "x".repeat(RUN_TITLE_CHARS + 10);
    const title = runTitle(long);
    expect(Array.from(title)).toHaveLength(RUN_TITLE_CHARS + 1);
    expect(title.endsWith("…")).toBe(true);
  });

  it("counts code points, not UTF-16 units", () => {
    expect(runTitle("查".repeat(RUN_TITLE_CHARS))).toBe("查".repeat(RUN_TITLE_CHARS));
  });
});

describe("toRunListEntry", () => {
  it("maps proto fields, including the run's original mode and model", () => {
    const entry = toRunListEntry(
      summary({
        run_id: "abc",
        approval_mode: "APPROVAL_MODE_READ_ONLY",
        model: { provider: "anthropic", model_id: "claude-sonnet-4-5", base_url: "" },
        status: "RUN_STATUS_EXECUTING",
      }),
    );
    expect(entry).toMatchObject({ runId: "abc", status: "executing", mode: "readonly", modelId: "anthropic/claude-sonnet-4-5", workspaceRoot: "/w/a" });
    expect(entry.title).toBe("do the thing");
    expect(entry.subagent).toBe(false);
  });

  it("maps the daemon's Plan mode to the composer's plan mode", () => {
    expect(toRunListEntry(summary({ approval_mode: "APPROVAL_MODE_PLAN" })).mode).toBe("plan");
  });

  it("keeps the fork source so the sidebar can mark a copied session", () => {
    const forked = toRunListEntry(summary({ run_id: "copy", fork_from_run_id: "src" }));
    expect(forked.forkFromRunId).toBe("src");
    expect(toRunListEntry(summary({ run_id: "plain" })).forkFromRunId).toBeNull();
    const [row] = sessionTaskRuns([forked]);
    expect(row?.forkFromRunId).toBe("src");
  });

  it("flags sub-agent runs so the task list can exclude them", () => {
    expect(toRunListEntry(summary({ kind: "RUN_KIND_SUBAGENT" })).subagent).toBe(true);
    expect(rootRuns([toRunListEntry(summary({ kind: "RUN_KIND_SUBAGENT" })), toRunListEntry(summary({ run_id: "root" }))]).map((r) => r.runId)).toEqual(["root"]);
  });

  it("leaves mode and model null for daemons that do not report them", () => {
    const entry = toRunListEntry(summary({}));
    expect(entry.mode).toBeNull();
    expect(entry.modelId).toBeNull();
    expect(entry.createdAtMs).toBe(1000);
  });
});

describe("filterDismissedTasks", () => {
  const entry = (runId: string): RunListEntry => ({
    runId,
    prompt: runId,
    title: runId,
    status: "completed",
    createdAtMs: 0,
    parentRunId: null,
    mode: null,
    modelId: null,
    subagent: false,
    workspaceRoot: "/w/a",
  });

  it("drops tasks whose session key was dismissed", () => {
    const runs = [entry("r1"), entry("r2")];
    const dismissed = new Set([sessionTaskKey(runs[0]!)]);
    expect(filterDismissedTasks(runs, dismissed).map((r) => r.runId)).toEqual(["r2"]);
  });
});

describe("sessionTaskRuns", () => {
  const entry = (
    runId: string,
    prompt: string,
    createdAtMs: number,
    parentRunId: string | null = null,
    status: RunListEntry["status"] = "completed",
  ): RunListEntry => ({
    runId,
    prompt,
    title: runTitle(prompt),
    status,
    createdAtMs,
    parentRunId,
    mode: null,
    modelId: null,
    subagent: false,
    workspaceRoot: "/w/a",
  });

  it("keeps the saved title through regrouping without changing searchable prompts", () => {
    const rows = sessionTaskRuns(
      [entry("r1", "登录失败，请帮我分析一下", 1000), entry("r2", "怎么修复", 2000, "r1")],
      { "/w/a/": { r1: "排查登录失败", r2: "追问" }, "/w/b": { r1: "其他项目" } },
    );
    const [row] = sessionTaskRuns(rows);
    expect(row).toMatchObject({
      title: "排查登录失败",
      prompt: "登录失败，请帮我分析一下",
      turnPrompts: ["登录失败，请帮我分析一下", "怎么修复"],
    });
    expect(sidebarTaskTitle(row!, {})).toBe("排查登录失败");
    expect(sidebarTaskTitle(row!, { "/w/a": { r1: "手动改名" } })).toBe("手动改名");
  });

  it("shows a placeholder while the first image is being summarized", () => {
    const runs = [entry("img", "", 1000)];
    expect(sessionTaskRuns(runs, {}, "新会话")[0]?.title).toBe("新会话");
    expect(sessionTaskRuns(runs, { "/w/a": { img: "登录失败截图" } }, "新会话")[0])
      .toMatchObject({ title: "登录失败截图", prompt: "" });
  });

  it("collapses a multi-turn chain into one sidebar row", () => {
    const runs = [
      entry("r1", "今天天气怎么样", 1000),
      entry("r2", "明天呢", 2000, "r1"),
      entry("r3", "后天呢", 3000, "r2"),
      entry("other", "有哪些客户", 2500),
    ];
    const tasks = sessionTaskRuns(runs);
    expect(tasks).toHaveLength(2);
    const weather = tasks.find((t) => t.runId === "r1");
    expect(weather).toMatchObject({
      runId: "r1",
      title: "今天天气怎么样",
      latestRunId: "r3",
      turnCount: 3,
      createdAtMs: 1000,
      latestActivityAtMs: 3000,
    });
    expect(tasks.find((t) => t.runId === "other")).toMatchObject({ latestRunId: "other", turnCount: undefined });
  });

  it("surfaces an in-flight turn on the session row", () => {
    const runs = [entry("r1", "first", 1000), entry("r2", "second", 2000, "r1", "executing")];
    expect(sessionTaskRuns(runs)[0]?.status).toBe("executing");
  });

  it("keeps one sidebar row when only follow-up runs are in ListRuns", () => {
    const runs = [entry("r2", "1+1=?", 2000, "r1")];
    const tasks = sessionTaskRuns(runs);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ runId: "r1", latestRunId: "r2" });
  });

  it("keeps the session root title when ListRuns only has parallel branches", () => {
    const branches = [entry("r2", "2+2=?", 2000, "r1"), entry("r3", "4+4=?", 3000, "r1")];
    expect(sessionTaskRuns(branches)[0]?.title).toBe("2+2=?");
    const withRoot = [...branches, entry("r1", "读取 demo/hello.ts 的前 1 行", 1000)];
    expect(sessionTaskRuns(withRoot)[0]).toMatchObject({
      runId: "r1",
      title: "读取 demo/hello.ts 的前 1 行",
      latestRunId: "r3",
      turnCount: 3,
    });
  });

  it("orders rows by the newest run inside each session", () => {
    const runs = [
      entry("old", "older session", 1000),
      entry("new", "newer session", 5000),
      entry("old-2", "follow-up", 9000, "old"),
    ];
    const rows = sessionTaskRuns(runs);
    expect(rows.map((t) => t.runId)).toEqual(["old", "new"]);
    // 行身份与标题仍取首轮，只有顺序和活动时间看最新一轮。
    expect(rows[0]).toMatchObject({
      title: "older session",
      createdAtMs: 1000,
      latestRunId: "old-2",
      latestActivityAtMs: 9000,
    });
  });

  it("is idempotent: re-aggregating session rows preserves latestActivityAtMs, order, and turn metadata", () => {
    const raw = [
      entry("old", "older session", 1000),
      entry("new", "newer session", 5000),
      entry("old-2", "follow-up", 9000, "old"),
    ];
    const first = sessionTaskRuns(raw);
    const second = sessionTaskRuns(first);
    expect(second.map((t) => t.runId)).toEqual(["old", "new"]);
    expect(second[0]).toMatchObject({
      runId: "old",
      title: "older session",
      createdAtMs: 1000,
      latestActivityAtMs: 9000,
      latestRunId: "old-2",
      turnCount: 2,
      turnPrompts: ["older session", "follow-up"],
    });
    const tree = buildWorkspaceTaskTree([{ path: "/w/a", name: "a" }], second);
    expect(tree[0]?.runs.map((t) => t.runId)).toEqual(["old", "new"]);
    expect(tree[0]?.runs[0]?.latestActivityAtMs).toBe(9000);
  });
});

describe("collectSessionChain", () => {
  const entry = (runId: string, createdAtMs: number, parentRunId: string | null = null): RunListEntry => ({
    runId,
    prompt: runId,
    title: runId,
    status: "completed",
    createdAtMs,
    parentRunId,
    mode: null,
    modelId: null,
    subagent: false,
    workspaceRoot: "/w/a",
  });

  it("collects follow-ups when ListRuns dropped the session root row", () => {
    const runs = [entry("r2", 2000, "r1"), entry("r3", 3000, "r1")];
    expect(collectSessionChain("r1", runs).map((r) => r.runId)).toEqual(["r2", "r3"]);
  });

  it("orders root to latest along parent_run_id", () => {
    const runs = [entry("r1", 1), entry("r2", 2, "r1"), entry("r3", 3, "r2")];
    expect(collectSessionChain("r1", runs).map((r) => r.runId)).toEqual(["r1", "r2", "r3"]);
  });

  it("includes parallel multitask branches under the same parent", () => {
    const runs = [entry("r1", 1), entry("r2", 2, "r1"), entry("r3", 3, "r1")];
    expect(collectSessionChain("r1", runs).map((r) => r.runId)).toEqual(["r1", "r2", "r3"]);
  });
});

describe("missingSessionRootIds", () => {
  const entry = (runId: string, parentRunId: string | null = null): RunListEntry => ({
    runId,
    prompt: runId,
    title: runId,
    status: "completed",
    createdAtMs: 0,
    parentRunId,
    mode: null,
    modelId: null,
    subagent: false,
    workspaceRoot: "/w/a",
  });

  it("lists session roots absent from a truncated ListRuns page", () => {
    const runs = [entry("r2", "r1"), entry("r3", "r1")];
    expect(missingSessionRootIds(runs)).toEqual(["r1"]);
    expect(missingSessionRootIds([entry("r1"), entry("r2", "r1")])).toEqual([]);
  });
});

describe("mergeRunListEntries", () => {
  const entry = (runId: string, createdAtMs: number): RunListEntry => ({
    runId,
    prompt: runId,
    title: runId,
    status: "completed",
    createdAtMs,
    parentRunId: null,
    mode: null,
    modelId: null,
    subagent: false,
    workspaceRoot: "/w/a",
  });

  it("adds missing rows and keeps newest-first order", () => {
    const merged = mergeRunListEntries([entry("b", 2000)], [entry("a", 3000), entry("b", 2000)]);
    expect(merged.map((r) => r.runId)).toEqual(["a", "b"]);
  });
});

describe("resolveSessionRoot", () => {
  const entry = (runId: string, parentRunId: string | null = null): RunListEntry => ({
    runId,
    prompt: runId,
    title: runId,
    status: "completed",
    createdAtMs: 0,
    parentRunId,
    mode: null,
    modelId: null,
    subagent: false,
    workspaceRoot: "/w/a",
  });

  it("walks the parent chain to the first turn", () => {
    const byId = new Map(
      [entry("r1"), entry("r2", "r1"), entry("r3", "r2")].map((r) => [r.runId, r]),
    );
    expect(resolveSessionRoot("r3", "r2", byId)).toBe("r1");
    expect(resolveSessionRoot("r1", null, byId)).toBe("r1");
  });
});

describe("groupRunsByWorkspace", () => {
  const entry = (runId: string, workspaceRoot: string, createdAtMs: number): RunListEntry => ({
    runId,
    prompt: runId,
    title: runId,
    status: "completed",
    createdAtMs,
    parentRunId: null,
    mode: null,
    modelId: null,
    subagent: false,
    workspaceRoot,
  });
  const runs: RunListEntry[] = [entry("1", "/w/a", 10), entry("2", "/w/b", 30), entry("3", "/w/a", 20)];

  it("puts the current workspace first and sorts runs newest first", () => {
    const groups = groupRunsByWorkspace(runs, "/w/a");
    expect(groups.map((g) => g.workspaceRoot)).toEqual(["/w/a", "/w/b"]);
    expect(groups[0]?.runs.map((r) => r.runId)).toEqual(["3", "1"]);
  });

  it("without a current workspace orders groups by their newest run", () => {
    const groups = groupRunsByWorkspace(runs, null);
    expect(groups.map((g) => g.workspaceRoot)).toEqual(["/w/b", "/w/a"]);
  });

  it("returns nothing for an empty list", () => {
    expect(groupRunsByWorkspace([], "/w/a")).toEqual([]);
  });
});

describe("buildWorkspaceTaskTree", () => {
  const entry = (runId: string, workspaceRoot: string, createdAtMs: number): RunListEntry => ({
    runId,
    prompt: runId,
    title: runId,
    status: "completed",
    createdAtMs,
    parentRunId: null,
    mode: null,
    modelId: null,
    subagent: false,
    workspaceRoot,
  });

  const recent = [
    { path: "/w/a", name: "a" },
    { path: "/w/b", name: "b" },
  ];

  it("nests runs under their workspace and preserves recent order", () => {
    const recent = [
      { path: "/w/a", name: "a", kind: "folder" as const },
      { path: "/w/b", name: "b", kind: "folder" as const },
    ];
    const runs = [entry("1", "/w/a", 10), entry("2", "/w/b", 30), entry("3", "/w/a", 20)];
    const tree = buildWorkspaceTaskTree(recent, runs);
    expect(tree.map((n) => n.path)).toEqual(["/w/a", "/w/b"]);
    expect(tree[0]?.runs.map((r) => r.runId)).toEqual(["3", "1"]);
    expect(tree[1]?.runs.map((r) => r.runId)).toEqual(["2"]);
  });

  it("lists workbench first when present in recents", () => {
    const recent = [
      { path: "/w/wb", name: "workbench", kind: "workbench" as const },
      { path: "/w/a", name: "a", kind: "folder" as const },
    ];
    const tree = buildWorkspaceTaskTree(recent, []);
    expect(tree.map((n) => n.kind)).toEqual(["workbench", "folder"]);
  });

  it("includes orphan workspaces that still have runs but were removed from recents", () => {
    const runs = [entry("9", "/w/old", 100)];
    const tree = buildWorkspaceTaskTree(recent, runs);
    expect(tree.some((n) => n.path === "/w/old" && !n.inRecents)).toBe(true);
  });

  it("shows recent workspaces even when they have no tasks", () => {
    const tree = buildWorkspaceTaskTree(recent, []);
    expect(tree.map((n) => n.path)).toEqual(["/w/a", "/w/b"]);
    expect(tree.every((n) => n.runs.length === 0)).toBe(true);
  });

  it("sorts pinned sessions above the rest of their workspace", () => {
    const runs = [entry("1", "/w/a", 10), entry("2", "/w/a", 20), entry("3", "/w/a", 30)];
    const tree = buildWorkspaceTaskTree(recent, runs, { "/w/a": ["1"] });
    expect(tree[0]?.runs.map((r) => r.runId)).toEqual(["1", "3", "2"]);
  });

  it("matches pinned paths across slash / drive-letter spelling", () => {
    const runs = [entry("1", "d:/w/a", 10), entry("2", "d:/w/a", 20)];
    const tree = buildWorkspaceTaskTree([{ path: "D:\\w\\a", name: "a" }], runs, { "D:\\w\\a": ["1"] });
    expect(tree[0]?.runs.map((r) => r.runId)).toEqual(["1", "2"]);
  });
});

describe("sidebarSpaceStaysVisible", () => {
  it("keeps workbench, the open space, and spaces that have tasks", () => {
    const workbench = { path: "/w/wb", kind: "workbench" as const, runs: [] };
    const openEmpty = { path: "/w/mcp", kind: "folder" as const, runs: [] };
    const withTask = { path: "/w/a", kind: "folder" as const, runs: [{ runId: "1" }] };
    const idle = { path: "/w/laji", kind: "folder" as const, runs: [] };
    expect(sidebarSpaceStaysVisible(workbench, "/w/mcp")).toBe(true);
    expect(sidebarSpaceStaysVisible(openEmpty, "/w/mcp")).toBe(true);
    expect(sidebarSpaceStaysVisible(withTask, "/w/mcp")).toBe(true);
    expect(sidebarSpaceStaysVisible(idle, "/w/mcp")).toBe(false);
  });
});

describe("sameWorkspace", () => {
  it("ignores trailing separators, slash direction and drive-letter case", () => {
    expect(sameWorkspace("/w/a", "/w/a/")).toBe(true);
    expect(sameWorkspace("D:\\ws\\waf", "d:/ws/waf")).toBe(true);
    expect(sameWorkspace("/w/a", "/w/b")).toBe(false);
  });
});

describe("sidebar draft entries", () => {
  it("creates a renderer-only draft row", () => {
    const draft = makeSidebarDraftEntry("/w/a", "sidebar-draft:1", "草稿");
    expect(draft.isDraft).toBe(true);
    expect(draft.title).toBe("草稿");
    expect(isSidebarDraftRunId(draft.runId)).toBe(true);
  });

  it("keeps drafts ahead of persisted sessions", () => {
    const draft = makeSidebarDraftEntry("/w/a", "sidebar-draft:1", "草稿");
    const persisted = sessionTaskRuns([
      {
        runId: "run-1",
        prompt: "hello",
        title: "hello",
        status: "completed",
        createdAtMs: 100,
        parentRunId: null,
        mode: null,
        modelId: null,
        subagent: false,
        workspaceRoot: "/w/a",
      },
    ]);
    const merged = sessionTaskRuns([draft, ...persisted]);
    expect(merged[0]?.isDraft).toBe(true);
    expect(merged[1]?.runId).toBe("run-1");
  });
});

describe("relativeTime", () => {
  const now = 10_000_000_000;
  it("buckets ages and falls back to a date for old entries", () => {
    expect(relativeTime(now - 5_000, now)).toEqual({ unit: "now" });
    expect(relativeTime(now - 5 * 60_000, now)).toEqual({ unit: "minutes", value: 5 });
    expect(relativeTime(now - 3 * 3_600_000, now)).toEqual({ unit: "hours", value: 3 });
    expect(relativeTime(now - 2 * 86_400_000, now)).toEqual({ unit: "days", value: 2 });
    expect(relativeTime(now - 30 * 86_400_000, now)).toEqual({ unit: "date", ms: now - 30 * 86_400_000 });
    expect(relativeTime(0, now)).toEqual({ unit: "date", ms: 0 });
  });
});

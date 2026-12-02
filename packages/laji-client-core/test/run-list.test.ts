import { describe, expect, it } from "vitest";

import {
  activeSessionRunId,
  filterDismissedTasks,
  normalizeDismissedKeys,
  sameWorkspace,
  sessionTaskKey,
  sessionTaskRuns,
  workspaceKey,
  type RunListEntry,
} from "../src/shared/run-list";

describe("workspace identity", () => {
  it("treats Windows paths case-insensitively", () => {
    // VS Code 报的文件夹大小写取决于用户怎么打开的，Electron 侧来自系统/对话框；
    // 只折叠盘符会让同一目录被判成两个工作区（会话列表因此空掉）。
    expect(sameWorkspace("D:\\workspace\\waf", "d:\\WORKSPACE\\WAF")).toBe(true);
    expect(sameWorkspace("C:\\Projects\\Demo\\", "c:/projects/demo")).toBe(true);
    expect(workspaceKey("D:\\Workspace\\Waf")).toBe("d:/workspace/waf");
  });

  it("keeps POSIX paths case-sensitive", () => {
    expect(sameWorkspace("/home/me/Repo", "/home/me/repo")).toBe(false);
    expect(workspaceKey("/home/me/Repo/")).toBe("/home/me/Repo");
    expect(sameWorkspace("/home/me/repo/", "/home/me/repo")).toBe(true);
  });

  it("ignores separator style and trailing separators", () => {
    expect(sameWorkspace("D:\\a\\b\\", "D:/a/b")).toBe(true);
    expect(sameWorkspace("D:\\a\\b", "D:\\a\\bc")).toBe(false);
  });

  it("re-normalises previously stored dismiss keys so old deletions stay deleted", () => {
    const run = { workspaceRoot: "D:\\Workspace\\Waf", runId: "run-1" } as RunListEntry;
    // 旧版本的键只小写盘符。
    expect(normalizeDismissedKeys(["D:/Workspace/Waf\0run-1"]).has(sessionTaskKey(run))).toBe(true);
    expect(filterDismissedTasks([run], new Set(["D:/Workspace/Waf\0run-1"]))).toEqual([]);
    expect(filterDismissedTasks([run], new Set(["D:/Workspace/Other\0run-1"]))).toEqual([run]);
  });
});

describe("active session row", () => {
  const turn = (runId: string, parentRunId: string | null, createdAtMs: number): RunListEntry => ({
    runId,
    parentRunId,
    createdAtMs,
    workspaceRoot: "D:\\Workspace\\Waf",
    prompt: runId,
    title: runId,
    status: "completed",
    mode: null,
    modelId: null,
    subagent: false,
  });

  // 会话 tab / 侧栏行用会话根作 runId（`sessionTaskRuns`），而宿主给的 `parentRunId` 是「下一轮挂到
  // 哪一轮」的锚点；直接拿锚点去比，多轮会话一个 tab 都不会高亮。
  const chain = [turn("root", null, 1), turn("turn-2", "root", 2), turn("turn-3", "turn-2", 3)];

  it("walks a multi-turn anchor back to the session root", () => {
    expect(activeSessionRunId(chain, "turn-3")).toBe("root");
    expect(sessionTaskRuns(chain)[0]?.runId).toBe("root");
  });

  it("falls back to the newest run, still resolved to the root", () => {
    expect(activeSessionRunId(chain, null)).toBe("root");
  });

  it("keeps a single-turn session and an unknown anchor unchanged", () => {
    expect(activeSessionRunId([turn("solo", null, 1)], "solo")).toBe("solo");
    expect(activeSessionRunId(chain, "not-loaded")).toBe("not-loaded");
    expect(activeSessionRunId([], null)).toBeNull();
  });
});

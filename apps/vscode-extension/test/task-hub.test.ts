import { describe, expect, it } from "vitest";

import type { RunView } from "../src/shared/model";
import {
  isComposerSideTaskRun,
  isLiveTaskHubRun,
  liveTaskHubRuns,
  orderTaskHubRuns,
  shouldShowTaskHub,
} from "@laji/ui/task-hub";

function run(
  id: string,
  status: RunView["status"],
  parentRunId: string | null = null,
  parallel?: boolean,
): RunView {
  return {
    runId: id,
    prompt: id,
    status,
    parentRunId,
    parallel,
    mode: "auto",
    modelId: "",
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 0,
    replay: false,
    items: [],
    metrics: null,
    error: null,
    lastSeq: 0,
    endedAtMs: null,
    streamError: null,
    contextBreakdown: null,
    queryRefined: null,
    lastCompaction: null,
    changes: null,
    restored: null,
    todos: [],
  };
}

describe("task hub run filters", () => {
  it("liveTaskHubRuns excludes created and terminal runs", () => {
    const list = [
      run("a", "created"),
      run("b", "executing"),
      run("c", "awaiting"),
      run("d", "completed"),
    ];
    expect(liveTaskHubRuns(list).map((r) => r.runId)).toEqual(["b", "c"]);
  });

  it("orderTaskHubRuns pins the main run first", () => {
    const list = [run("b", "executing", "main"), run("main", "executing")];
    expect(orderTaskHubRuns(list, "main").map((r) => r.runId)).toEqual(["main", "b"]);
  });

  it("isLiveTaskHubRun matches executing and awaiting only", () => {
    expect(isLiveTaskHubRun("executing")).toBe(true);
    expect(isLiveTaskHubRun("awaiting")).toBe(true);
    expect(isLiveTaskHubRun("created")).toBe(false);
  });

  it("liveTaskHubRuns excludes delegated sub-agent child runs", () => {
    const list = [
      run("parent", "executing"),
      run("sub-1", "executing", "parent"),
      run("sub-2", "executing", "parent"),
      run("parallel", "executing", "parent", true),
    ];
    expect(liveTaskHubRuns(list).map((r) => r.runId)).toEqual(["parent", "parallel"]);
    expect(isComposerSideTaskRun(run("sub-1", "executing", "parent"))).toBe(false);
    expect(isComposerSideTaskRun(run("parallel", "executing", "parent", true))).toBe(true);
  });
});

describe("shouldShowTaskHub", () => {
  it("hides a single main run and shows only real concurrency", () => {
    const mainOnly = [run("main", "executing")];
    expect(shouldShowTaskHub(mainOnly, 0)).toBe(false);
    expect(shouldShowTaskHub([], 0)).toBe(false);
    // 第二个同时在跑的 Run、并行分支、排队条目，任一存在就露头。
    expect(shouldShowTaskHub([run("main", "executing"), run("b", "executing", "main", true)], 0)).toBe(true);
    expect(shouldShowTaskHub([run("b", "executing", "main", true)], 0)).toBe(true);
    expect(shouldShowTaskHub(mainOnly, 1)).toBe(true);
  });
});

import { describe, expect, it } from "vitest";

import type { RunView, SubagentItem, ToolItem } from "../src/shared/model";
import { runStreamLine, subtaskStreamLine } from "@laji/ui/run-stream-line";

const t = (key: string): string => key;

const subagent: SubagentItem = {
  kind: "subagent",
  id: "sub-9",
  childRunId: "child-9",
  task: "read three files",
  subagentKind: "explore",
  status: "executing",
  summaryLen: 0,
};

const spawnRunning: ToolItem = {
  kind: "tool",
  id: "spawn",
  callId: "spawn",
  toolName: "builtin:spawn_subagent",
  argumentsJson: '{"kind":"explore","task":"read three files"}',
  state: "running",
  output: "[sub-agent child-9 (explore) Running]",
  outputBytes: 0,
  durationMs: 0,
  startedAtMs: 100,
};

describe("subtaskStreamLine", () => {
  it("shows sync waiting while spawn_subagent is still running", () => {
    expect(subtaskStreamLine(subagent, undefined, t, spawnRunning)).toBe("subagent.stream.syncWaiting");
  });

  it("shows sync waiting before childRunId binds (not stuck on spawning)", () => {
    const pending: SubagentItem = {
      ...subagent,
      childRunId: "",
      id: "sub-pending",
      status: "executing",
    };
    const spawnNoOutput: ToolItem = {
      ...spawnRunning,
      output: "",
    };
    expect(subtaskStreamLine(pending, undefined, t, spawnNoOutput)).toBe("subagent.stream.syncWaiting");
  });

  it("shows async running for async_subagent spawns", () => {
    const asyncSpawn: ToolItem = {
      ...spawnRunning,
      toolName: "builtin:async_subagent",
    };
    expect(subtaskStreamLine(subagent, undefined, t, asyncSpawn)).toBe("subagent.stream.asyncRunning");
  });

  it("shows dispatching while async spawn tool is running without child id yet", () => {
    const pending: SubagentItem = {
      ...subagent,
      childRunId: "",
      id: "sub-pending",
      status: "executing",
    };
    const asyncSpawn: ToolItem = {
      ...spawnRunning,
      toolName: "builtin:async_subagent",
      output: "",
    };
    expect(subtaskStreamLine(pending, undefined, t, asyncSpawn)).toBe("subagent.stream.dispatching");
  });

  it("surfaces spawn tool error output on failed delegate rows", () => {
    const failedSpawn: ToolItem = {
      ...spawnRunning,
      toolName: "builtin:async_subagent",
      state: "failed",
      output: "invalid subagent arguments: unknown preset",
    };
    const pending: SubagentItem = {
      ...subagent,
      childRunId: "",
      status: "executing",
    };
    expect(subtaskStreamLine({ ...pending, status: "failed" }, undefined, t, failedSpawn)).toBe(
      "invalid subagent arguments: unknown preset",
    );
  });

  it("shows child run live stream when session has the child run", () => {
    const childRun: RunView = {
      runId: "child-9",
      prompt: "read three files",
      parentRunId: "parent",
      mode: null,
      modelId: null,
      explicitPaths: [],
      openFilesCount: 0,
      selection: null,
      createdAtMs: 1,
      replay: false,
      status: "executing",
      items: [
        {
          kind: "tool",
          id: "read",
          callId: "read",
          toolName: "builtin:read_file",
          argumentsJson: '{"path":"ContactController.java"}',
          state: "running",
          output: "",
          outputBytes: 0,
          durationMs: 0,
          startedAtMs: 2,
        },
      ],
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
    const line = subtaskStreamLine(subagent, childRun, t, spawnRunning);
    expect(line).toContain("stream.reading");
    expect(line).toContain("ContactController.java");
  });
});

describe("runStreamLine terminal summaries", () => {
  const baseRun = (): Omit<RunView, "items" | "status"> => ({
    runId: "child",
    prompt: "task",
    parentRunId: "parent",
    mode: null,
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 1,
    replay: false,
    metrics: null,
    error: null,
    lastSeq: 0,
    endedAtMs: 100,
    streamError: null,
    contextBreakdown: null,
    queryRefined: null,
    lastCompaction: null,
    changes: null,
    restored: null,
    todos: [],
  });

  it("labels grep with no matches instead of raw tool output", () => {
    const run: RunView = {
      ...baseRun(),
      status: "completed",
      items: [
        {
          kind: "tool",
          id: "grep-1",
          callId: "grep-1",
          toolName: "builtin:grep",
          argumentsJson: '{"pattern":"ContactSummary","path":"src"}',
          state: "ok",
          output: "no matches",
          outputBytes: 11,
          durationMs: 10,
          startedAtMs: 2,
        },
      ],
    };
    const line = runStreamLine(run, t);
    expect(line).toContain("stream.exploreGrepped");
    expect(line).toContain("subagent.stream.searchNoMatch");
    expect(line).not.toContain("no matches");
  });

  it("labels grep hits with file name instead of code line", () => {
    const run: RunView = {
      ...baseRun(),
      status: "completed",
      items: [
        {
          kind: "tool",
          id: "grep-2",
          callId: "grep-2",
          toolName: "builtin:grep",
          argumentsJson: '{"pattern":"detail","path":"src"}',
          state: "ok",
          output: "src/main/ContactSummaryController.java:28:@GetMapping(\"/detail\")",
          outputBytes: 60,
          durationMs: 10,
          startedAtMs: 2,
        },
      ],
    };
    const line = runStreamLine(run, t);
    expect(line).toContain("stream.exploreGrepped");
    expect(line).toContain("ContactSummaryController.java");
    expect(line).not.toContain("@GetMapping");
  });

  it("summarizes multi-step explore runs", () => {
    const run: RunView = {
      ...baseRun(),
      status: "completed",
      items: [
        {
          kind: "tool",
          id: "read-1",
          callId: "read-1",
          toolName: "builtin:read_file",
          argumentsJson: '{"path":"src/A.java"}',
          state: "ok",
          output: "ok",
          outputBytes: 2,
          durationMs: 5,
          startedAtMs: 2,
        },
        {
          kind: "tool",
          id: "grep-1",
          callId: "grep-1",
          toolName: "builtin:grep",
          argumentsJson: '{"pattern":"foo","path":"src"}',
          state: "ok",
          output: "no matches",
          outputBytes: 11,
          durationMs: 5,
          startedAtMs: 3,
        },
        {
          kind: "tool",
          id: "read-2",
          callId: "read-2",
          toolName: "builtin:read_file",
          argumentsJson: '{"path":"src/B.java"}',
          state: "ok",
          output: "ok",
          outputBytes: 2,
          durationMs: 5,
          startedAtMs: 4,
        },
      ],
    };
    const line = runStreamLine(run, t);
    expect(line).toContain("stream.exploredPrefix");
    expect(line).toContain("stream.exploreFilesOnly");
    expect(line).toContain("stream.exploreSearchesOnly");
  });
});

import { describe, expect, it } from "vitest";

import type { SubagentItem, ToolItem } from "../src/shared/model";
import { subagentSpawnExecutionMode } from "@laji/client-core/shared/subagent-spawn";
import {
  delegateGroupSummary,
  resolveSpawnToolForSubagent,
  resolveSubtaskActionRunId,
  resolveSubtaskChildRun,
  segmentRunItemsForStream,
} from "@laji/ui/subagent-delegate-timeline";
import type { RunView } from "../src/shared/model";

const spawnTool: ToolItem = {
  kind: "tool",
  id: "spawn-1",
  callId: "s1",
  toolName: "builtin:spawn_subagent",
  argumentsJson: '{"kind":"explore","task":"audit session.ts"}',
  state: "ok",
  output: "",
  outputBytes: 0,
  durationMs: 1,
  startedAtMs: 1,
};

const subagent: SubagentItem = {
  kind: "subagent",
  id: "sub-1",
  childRunId: "child-1",
  task: "audit session.ts",
  subagentKind: "explore",
  status: "executing",
  summaryLen: 0,
};

describe("segmentRunItemsForStream", () => {
  it("groups spawn tool with following subagents into one delegate segment", () => {
    const segments = segmentRunItemsForStream([
      { kind: "reasoning", id: "r1", text: "think" },
      spawnTool,
      subagent,
      { kind: "reasoning", id: "r2", text: "after" },
    ]);
    expect(segments.map((s) => s.kind)).toEqual(["stream", "delegate", "stream"]);
    const delegate = segments[1];
    if (delegate?.kind !== "delegate") throw new Error("expected delegate");
    expect(delegate.group.description).toBe("");
    expect(delegate.group.subagentKind).toBe("explore");
    expect(delegate.group.subagents).toHaveLength(1);
  });

  it("keeps subagent-only runs as delegate segments", () => {
    const segments = segmentRunItemsForStream([subagent]);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.kind).toBe("delegate");
  });

  it("coalesces adjacent parallel delegate groups into one section", () => {
    const subagent2: SubagentItem = {
      ...subagent,
      id: "sub-2",
      childRunId: "child-2",
      task: "audit session.ts",
    };
    const spawn2: ToolItem = {
      ...spawnTool,
      id: "spawn-2",
      callId: "s2",
      argumentsJson: '{"kind":"explore","task":"audit session.ts"}',
    };
    const segments = segmentRunItemsForStream([spawnTool, subagent, spawn2, subagent2]);
    expect(segments.map((s) => s.kind)).toEqual(["delegate"]);
    const delegate = segments[0];
    if (delegate?.kind !== "delegate") throw new Error("expected delegate");
    expect(delegate.group.subagents).toHaveLength(2);
  });

  it("synthesizes a row from a running spawn tool before SubagentStarted arrives", () => {
    const runningSpawn: ToolItem = {
      ...spawnTool,
      state: "running",
      output: "",
    };
    const segments = segmentRunItemsForStream([runningSpawn]);
    const delegate = segments[0];
    if (delegate?.kind !== "delegate") throw new Error("expected delegate");
    expect(delegate.group.subagents).toHaveLength(1);
    expect(delegate.group.subagents[0]).toMatchObject({
      task: "audit session.ts",
      subagentKind: "explore",
      status: "executing",
    });
  });

  it("binds orphan subagent rows from spawn tool output", () => {
    const orphan: SubagentItem = {
      ...subagent,
      id: "sub-seq-9",
      childRunId: "",
    };
    const completedSpawn: ToolItem = {
      ...spawnTool,
      output: "[sub-agent child-1 (explore) Completed]\nsummary",
    };
    const segments = segmentRunItemsForStream([completedSpawn, orphan]);
    const delegate = segments[0];
    if (delegate?.kind !== "delegate") throw new Error("expected delegate");
    expect(delegate.group.subagents[0]?.childRunId).toBe("child-1");
  });
});

describe("subagentSpawnExecutionMode", () => {
  it("maps spawn vs async_subagent tools", () => {
    expect(subagentSpawnExecutionMode("builtin:spawn_subagent")).toBe("sync");
    expect(subagentSpawnExecutionMode("builtin:subagent")).toBe("sync");
    expect(subagentSpawnExecutionMode("builtin:async_subagent")).toBe("async");
  });
});

describe("resolveSpawnToolForSubagent", () => {
  it("matches spawn tools by task when multiple spawns share one delegate group", () => {
    const syncSpawn: ToolItem = {
      ...spawnTool,
      id: "spawn-sync",
      callId: "c-sync",
      toolName: "builtin:spawn_subagent",
      argumentsJson: '{"kind":"general","task":"sync task"}',
    };
    const asyncSpawn: ToolItem = {
      ...spawnTool,
      id: "spawn-async",
      callId: "c-async",
      toolName: "builtin:async_subagent",
      argumentsJson: '{"kind":"general","task":"async task"}',
    };
    const syncRow: SubagentItem = { ...subagent, id: "sub-sync", task: "sync task", childRunId: "" };
    const asyncRow: SubagentItem = { ...subagent, id: "sub-async", task: "async task", childRunId: "" };
    expect(resolveSpawnToolForSubagent(syncRow, [syncSpawn, asyncSpawn])?.toolName).toBe("builtin:spawn_subagent");
    expect(resolveSpawnToolForSubagent(asyncRow, [syncSpawn, asyncSpawn])?.toolName).toBe("builtin:async_subagent");
  });
});

describe("delegateGroupSummary", () => {
  it("uses kind tags instead of full task prompts for multi-spawn batches", () => {
    const subagent2: SubagentItem = {
      ...subagent,
      id: "sub-2",
      childRunId: "child-2",
      subagentKind: "generalPurpose",
      task: "long task prompt that should not appear in the accordion header",
    };
    expect(delegateGroupSummary([subagent, subagent2])).toBe("explore + generalPurpose");
  });
});

describe("resolveSubtaskActionRunId", () => {
  it("reads child id from spawn tool output when timeline row is still empty", () => {
    const orphan: SubagentItem = { ...subagent, childRunId: "" };
    const spawnWithChild: ToolItem = {
      ...spawnTool,
      state: "running",
      output: "[sub-agent child-42 (explore) Running]",
    };
    expect(resolveSubtaskActionRunId(orphan, undefined, spawnWithChild)).toBe("child-42");
  });
});

describe("resolveSubtaskChildRun", () => {
  const childRun: RunView = {
    runId: "child-9",
    prompt: "audit session.ts for handlers",
    parentRunId: "parent-1",
    mode: null,
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 1,
    replay: false,
    status: "executing",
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

  it("matches by childRunId when present", () => {
    expect(resolveSubtaskChildRun(subagent, [childRun])).toMatchObject({ runId: "child-9" });
  });

  it("falls back to prompt prefix when childRunId is empty", () => {
    const orphan: SubagentItem = { ...subagent, childRunId: "" };
    expect(resolveSubtaskChildRun(orphan, [childRun])).toMatchObject({ runId: "child-9" });
  });

  it("matches spawn output before fuzzy prompt match", () => {
    const orphan: SubagentItem = { ...subagent, childRunId: "" };
    const spawnWithChild: ToolItem = {
      ...spawnTool,
      output: "[sub-agent child-9 (explore) Running]",
    };
    expect(resolveSubtaskChildRun(orphan, [childRun], spawnWithChild)).toMatchObject({ runId: "child-9" });
  });

  it("falls back to parent child index when sync spawn is still running without output", () => {
    const orphan: SubagentItem = { ...subagent, childRunId: "", task: "unique sync task alpha" };
    const runningSpawn: ToolItem = { ...spawnTool, state: "running", output: "" };
    const child: RunView = {
      ...childRun,
      runId: "child-sync-1",
      prompt: "unique sync task alpha",
      parentRunId: "parent-1",
      createdAtMs: 10,
    };
    expect(
      resolveSubtaskChildRun(orphan, [child], runningSpawn, { parentRunId: "parent-1", index: 0 }),
    ).toMatchObject({ runId: "child-sync-1" });
    expect(
      resolveSubtaskActionRunId(orphan, undefined, runningSpawn, { parentRunId: "parent-1", index: 0 }, [child]),
    ).toBe("child-sync-1");
  });

  it("matches JSON spawn task to mirror prompt goal text", () => {
    const goal = "在 Java+Maven 仓库中为联系人信息补充 HTTP 接口";
    const orphan: SubagentItem = {
      ...subagent,
      childRunId: "",
      task: JSON.stringify({ goal, constraints: ["Spring Boot"] }),
    };
    const runningSpawn: ToolItem = { ...spawnTool, state: "running", output: "" };
    const child: RunView = {
      ...childRun,
      runId: "child-json-1",
      prompt: goal,
      parentRunId: "parent-1",
      createdAtMs: 10,
    };
    expect(
      resolveSubtaskChildRun(orphan, [child], runningSpawn, { parentRunId: "parent-1", index: 0 }),
    ).toMatchObject({ runId: "child-json-1" });
  });
});

// ---------------------------------------------------------------------------
// Regression: delegate accordion must be grouped per live batch.
// A batch stays one accordion while at least one of its subagents is live; once
// the whole batch is terminal, the next delegation opens a NEW accordion at its
// own position in the timeline (it must not be glued onto the previous one).
// ---------------------------------------------------------------------------
const batchSpawn = (n: number, state: ToolItem["state"] = "ok"): ToolItem => ({
  kind: "tool",
  id: `spawn-${n}`,
  callId: `c-${n}`,
  toolName: "builtin:spawn_subagent",
  argumentsJson: `{"kind":"explore","task":"batch task ${n}"}`,
  state,
  output: "",
  outputBytes: 0,
  durationMs: 1,
  startedAtMs: n,
});

const batchSub = (n: number, status: SubagentItem["status"]): SubagentItem => ({
  kind: "subagent",
  id: `sub-${n}`,
  childRunId: `child-${n}`,
  task: `batch task ${n}`,
  subagentKind: "explore",
  status,
  summaryLen: 0,
});

const batchReasoning = (n: number) => ({ kind: "reasoning" as const, id: `br-${n}`, text: "thinking" });

describe("segmentRunItemsForStream — delegate batch grouping", () => {
  const delegateSegments = (segments: ReturnType<typeof segmentRunItemsForStream>) =>
    segments.filter(
      (seg): seg is Extract<ReturnType<typeof segmentRunItemsForStream>[number], { kind: "delegate" }> =>
        seg.kind === "delegate",
    );

  it("merges spawns of one live batch that are split by stream rows into a single delegate segment", () => {
    const segments = segmentRunItemsForStream([
      batchReasoning(1),
      batchSpawn(1, "running"),
      batchSub(1, "executing"),
      batchReasoning(2),
      batchSpawn(2, "running"),
      batchSub(2, "executing"),
    ]);
    expect(segments.map((s) => s.kind)).toEqual(["stream", "delegate", "stream"]);
    const [delegate] = delegateSegments(segments);
    if (!delegate) throw new Error("expected one delegate segment");
    expect(delegate.group.subagents.map((row) => row.childRunId).sort()).toEqual(["child-1", "child-2"]);
  });

  it("opens a new delegate segment once the previous batch is fully terminal", () => {
    const segments = segmentRunItemsForStream([
      batchSpawn(1, "ok"),
      batchSub(1, "completed"),
      batchReasoning(2),
      batchSpawn(2, "running"),
      batchSub(2, "executing"),
    ]);
    expect(segments.map((s) => s.kind)).toEqual(["delegate", "stream", "delegate"]);
    const delegates = delegateSegments(segments);
    expect(delegates).toHaveLength(2);
    expect(delegates[0]!.group.subagents.map((row) => row.childRunId)).toEqual(["child-1"]);
    expect(delegates[0]!.group.subagents.every((row) => row.status === "completed")).toBe(true);
    expect(delegates[1]!.group.subagents.map((row) => row.childRunId)).toEqual(["child-2"]);
    expect(delegates[1]!.group.subagents.some((row) => row.status === "executing")).toBe(true);
  });

  it("yields three delegate segments for three consecutive finished/live batches", () => {
    const segments = segmentRunItemsForStream([
      batchSpawn(1, "ok"),
      batchSub(1, "completed"),
      batchReasoning(1),
      batchSpawn(2, "ok"),
      batchSub(2, "completed"),
      batchReasoning(2),
      batchSpawn(3, "running"),
      batchSub(3, "executing"),
    ]);
    expect(segments.map((s) => s.kind)).toEqual(["delegate", "stream", "delegate", "stream", "delegate"]);
    const delegates = delegateSegments(segments);
    expect(delegates).toHaveLength(3);
    expect(delegates.map((d) => d.group.subagents[0]?.childRunId)).toEqual(["child-1", "child-2", "child-3"]);
  });

  it("keeps the second batch's segment after the first, not at the timeline head", () => {
    const segments = segmentRunItemsForStream([
      batchReasoning(0),
      batchSpawn(1, "ok"),
      batchSub(1, "completed"),
      batchReasoning(1),
      batchSpawn(2, "running"),
      batchSub(2, "executing"),
    ]);
    expect(segments.map((s) => s.kind)).toEqual(["stream", "delegate", "stream", "delegate"]);
    const firstDelegateIndex = segments.findIndex((s) => s.kind === "delegate");
    const secondDelegateIndex = segments.findIndex((s, i) => i > firstDelegateIndex && s.kind === "delegate");
    expect(firstDelegateIndex).toBeGreaterThan(0);
    expect(secondDelegateIndex).toBeGreaterThan(firstDelegateIndex);
    expect(segments[firstDelegateIndex]!.kind).toBe("delegate");
  });

  it("keeps an uninterrupted run of adjacent spawns as a single delegate segment", () => {
    const segments = segmentRunItemsForStream([
      batchSpawn(1, "running"),
      batchSub(1, "executing"),
      batchSpawn(2, "running"),
      batchSub(2, "executing"),
      batchSpawn(3, "running"),
      batchSub(3, "executing"),
    ]);
    expect(segments.map((s) => s.kind)).toEqual(["delegate"]);
    const [delegate] = delegateSegments(segments);
    if (!delegate) throw new Error("expected one delegate segment");
    expect(delegate.group.subagents).toHaveLength(3);
  });

  it("leaves a run with no delegations unchanged (zero delegate segments)", () => {
    const segments = segmentRunItemsForStream([batchReasoning(1), batchReasoning(2)]);
    expect(segments.map((s) => s.kind)).toEqual(["stream"]);
    expect(delegateSegments(segments)).toHaveLength(0);
  });

  it("keeps a single live delegation as exactly one delegate segment", () => {
    const segments = segmentRunItemsForStream([
      batchReasoning(1),
      batchSpawn(1, "running"),
      batchSub(1, "executing"),
    ]);
    expect(segments.map((s) => s.kind)).toEqual(["stream", "delegate"]);
    const delegates = delegateSegments(segments);
    expect(delegates).toHaveLength(1);
    expect(delegates[0]!.group.subagents).toHaveLength(1);
  });
});

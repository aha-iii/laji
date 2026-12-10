import { describe, expect, it } from "vitest";

import type { RunItem, RunView } from "@laji/client-core/shared/model";
import { mergeTimelinesWithModelInteractions } from "@laji/ui/model-interaction-log";
import { buildInspectorTimelines } from "@laji/ui/session-inspector-model";

function baseRun(items: RunItem[]): RunView {
  return {
    runId: "run-1",
    prompt: "test",
    parentRunId: null,
    mode: "auto",
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 0,
    replay: false,
    status: "completed",
    items,
    metrics: null,
    error: null,
    lastSeq: 1,
    endedAtMs: 1,
    streamError: null,
    contextBreakdown: null,
    queryRefined: null,
    lastCompaction: null,
    changes: null,
    restored: null,
    todos: [],
  };
}

describe("buildInspectorTimelines", () => {
  it("inserts 模型返回 before orphan update_todos after context assembly", () => {
    const items: RunItem[] = [
      {
        kind: "contextBreakdown",
        id: "ctx-1",
        requestPressureTokens: 100,
        staticPrefixTokens: 10,
        dynamicContextTokens: 20,
        historyTokens: 70,
        maxContextTokens: 128000,
        pressureRatio: 0.001,
        estimatedFromProvider: false,
        recentActions: [],
      },
      {
        kind: "tool",
        id: "todo-tool",
        callId: "call-todo",
        toolName: "builtin:update_todos",
        argumentsJson: JSON.stringify({
          todos: [{ id: "1", content: "明确审查范围", status: "in_progress" }],
        }),
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 0,
        startedAtMs: 100,
      },
    ];
    const timeline = buildInspectorTimelines(baseRun(items), "sess")[0];
    const steps = timeline?.steps ?? [];
    expect(steps.map((s) => s.title)).toEqual(["上下文处理 · 组装本回合输入", "模型返回", "update_todos"]);
    expect(steps[1]?.fields.some((f) => f.k === "模型返回 · tool_calls")).toBe(true);
  });

  it("creates one child pill per subagent childRunId (same kind)", () => {
    const childIds = ["child-a", "child-b", "child-c", "child-d"] as const;
    const items: RunItem[] = childIds.flatMap((id, i) => [
      {
        kind: "subagent" as const,
        id: `sub-${id}`,
        childRunId: id,
        subagentKind: "explore",
        task: `task ${i + 1}`,
        status: "completed" as const,
        summaryLen: 10,
      },
    ]);
    const childRuns: RunView[] = childIds.map((id, i) => ({
      ...baseRun([
        {
          kind: "tool",
          id: `tool-${id}`,
          callId: `call-${id}`,
          toolName: "builtin:read_file",
          argumentsJson: JSON.stringify({ path: `/file${i}.java` }),
          state: "ok",
          output: "ok",
          outputBytes: 2,
          durationMs: 5,
          startedAtMs: 200 + i,
        },
      ]),
      runId: id,
      parentRunId: "run-1",
      prompt: `task ${i + 1}`,
    }));
    const timelines = buildInspectorTimelines(baseRun(items), "sess", {
      allRuns: [baseRun(items), ...childRuns],
    });
    expect(timelines).toHaveLength(5);
    const children = timelines.filter((t) => t.pill.role === "child");
    expect(children).toHaveLength(4);
    expect(children.map((t) => t.key).sort()).toEqual(
      childIds.map((id) => `child:${id}`).sort(),
    );
    for (const id of childIds) {
      const tl = timelines.find((t) => t.key === `child:${id}`)!;
      expect(tl.steps.length).toBeGreaterThan(1);
      expect(tl.steps.some((s) => s.toolName === "read_file")).toBe(true);
    }
  });

  it("forks two parent-rail lanes after one model turn that spawned sync+async explorers", () => {
    const items: RunItem[] = [
      {
        kind: "assistant",
        id: "asst-1",
        text: "先查苏州和南京天气",
      },
      {
        kind: "tool",
        id: "spawn-sync",
        callId: "tc-sync",
        toolName: "builtin:subagent",
        argumentsJson: JSON.stringify({
          kind: "explore",
          mode: "sync",
          task: "查苏州天气",
        }),
        state: "ok",
        output: "[sub-agent child-suzhou completed]",
        outputBytes: 32,
        durationMs: 10,
        startedAtMs: 100,
      },
      {
        kind: "tool",
        id: "spawn-async",
        callId: "tc-async",
        toolName: "builtin:subagent",
        argumentsJson: JSON.stringify({
          kind: "explore",
          mode: "async",
          task: "查南京天气",
        }),
        state: "ok",
        output: "[sub-agent child-nanjing completed]",
        outputBytes: 32,
        durationMs: 8,
        startedAtMs: 110,
      },
      {
        kind: "subagent",
        id: "sub-suzhou",
        childRunId: "child-suzhou",
        subagentKind: "explore",
        task: "查苏州天气",
        status: "completed",
        summaryLen: 20,
      },
      {
        kind: "subagent",
        id: "sub-nanjing",
        childRunId: "child-nanjing",
        subagentKind: "explore",
        task: "查南京天气",
        status: "completed",
        summaryLen: 20,
      },
      {
        kind: "tool",
        id: "wait-1",
        callId: "tc-wait",
        toolName: "builtin:wait_subagent",
        argumentsJson: JSON.stringify({ child_run_id: "child-nanjing" }),
        state: "ok",
        output: "ok",
        outputBytes: 2,
        durationMs: 4,
        startedAtMs: 200,
      },
      {
        kind: "assistant",
        id: "asst-2",
        text: "苏州晴，南京阴。",
      },
    ];

    const root = buildInspectorTimelines(baseRun(items), "sess")[0]!;
    const par = root.parallel;
    expect(par).toBeDefined();
    expect(par!.lanes).toHaveLength(2);

    const handoffs = root.steps.filter((s) => s.bind.startsWith("子任务"));
    expect(handoffs).toHaveLength(2);
    expect(handoffs.map((s) => s.title).sort()).toEqual(["查南京天气", "查苏州天气"]);
    expect(handoffs.every((s) => s.statusText === "已返回")).toBe(true);
    expect(handoffs.every((s) => s.fields.some((f) => f.k === "任务" && !f.v.trim().startsWith("{")))).toBe(true);
    expect(par!.lanes.flatMap((l) => l.stepNs).sort()).toEqual(handoffs.map((s) => s.n).sort());

    const spawnReturn = root.steps.find(
      (s) => s.title.startsWith("模型返回") && s.bind.includes("call_id=tc-sync"),
    );
    expect(spawnReturn).toBeDefined();
    expect(par!.afterStepN).toBe(spawnReturn!.n);

    const modes = par!.lanes.map((l) => l.mode).sort();
    expect(modes).toEqual(["async", "sync"]);
    expect(par!.lanes.map((l) => l.runKey).sort()).toEqual([
      "child:child-nanjing",
      "child:child-suzhou",
    ]);
  });

  it("keeps fork anchors aligned after TO MODEL cards are inserted", () => {
    const items: RunItem[] = [
      {
        kind: "assistant",
        id: "asst-1",
        text: "先查苏州和南京天气",
      },
      {
        kind: "tool",
        id: "spawn-sync",
        callId: "tc-sync",
        toolName: "builtin:subagent",
        argumentsJson: JSON.stringify({
          kind: "explore",
          mode: "sync",
          task: "查苏州天气",
        }),
        state: "ok",
        output: "[sub-agent child-suzhou completed]",
        outputBytes: 32,
        durationMs: 10,
        startedAtMs: 100,
      },
      {
        kind: "tool",
        id: "spawn-async",
        callId: "tc-async",
        toolName: "builtin:subagent",
        argumentsJson: JSON.stringify({
          kind: "explore",
          mode: "async",
          task: "查南京天气",
        }),
        state: "ok",
        output: "[sub-agent child-nanjing completed]",
        outputBytes: 32,
        durationMs: 8,
        startedAtMs: 110,
      },
      {
        kind: "subagent",
        id: "sub-suzhou",
        childRunId: "child-suzhou",
        subagentKind: "explore",
        task: "查苏州天气",
        status: "completed",
        summaryLen: 20,
      },
      {
        kind: "subagent",
        id: "sub-nanjing",
        childRunId: "child-nanjing",
        subagentKind: "explore",
        task: "查南京天气",
        status: "completed",
        summaryLen: 20,
      },
      {
        kind: "assistant",
        id: "asst-2",
        text: "苏州晴，南京阴。",
      },
    ];

    const timelines = buildInspectorTimelines(baseRun(items), "sess");
    const merged = mergeTimelinesWithModelInteractions(timelines, {
      mergeEnabled: true,
      runId: "run-1",
      unavailableReason: "日志不存在",
    });
    const root = merged[0]!;
    const par = root.parallel;
    expect(par).toBeDefined();

    const spawnReturn = root.steps.find(
      (s) => s.title.startsWith("模型返回") && s.bind.includes("call_id=tc-sync"),
    );
    const handoffs = root.steps.filter((s) => s.bind.startsWith("子任务"));
    expect(spawnReturn).toBeDefined();
    expect(handoffs).toHaveLength(2);
    expect(par!.afterStepN).toBe(spawnReturn!.n);
    expect(par!.lanes.flatMap((l) => l.stepNs).sort()).toEqual(handoffs.map((s) => s.n).sort());
    expect(root.steps.some((s) => s.title === "发给模型的数据")).toBe(true);
    expect(par!.afterStepN).toBeGreaterThan(timelines[0]!.parallel!.afterStepN);
  });
});

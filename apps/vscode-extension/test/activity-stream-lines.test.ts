import { describe, expect, it } from "vitest";

import type { RunItem } from "../src/shared/model";
import { buildStreamLines } from "@laji/ui/activity-stream-lines";
import { buildActivityStreamBlocks } from "@laji/ui/activity-stream-pipeline";

const t = (key: string): string => key;
const tn = (key: string, n: number): string => `${key}:${n}`;

describe("buildStreamLines reasoning live", () => {
  it("keeps reasoning live when it is still the tail item", () => {
    const items: RunItem[] = [{ kind: "reasoning", id: "r1", text: "plan", startedAtMs: 0 }];
    const lines = buildStreamLines(items, 1_000, null, t, tn);
    expect(lines[0]).toMatchObject({ kind: "reasoning", live: true });
  });

  it("marks reasoning settled once a tool is appended after it", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "plan", startedAtMs: 0 },
      {
        kind: "tool",
        id: "t1",
        callId: "t1",
        toolName: "builtin:read_file",
        argumentsJson: '{"path":"a.ts"}',
        state: "running",
        output: "",
        outputBytes: 0,
        durationMs: 0,
        startedAtMs: 500,
      },
    ];
    const lines = buildStreamLines(items, 2_000, null, t, tn);
    expect(lines[0]).toMatchObject({ kind: "reasoning", live: false });
  });

  it("paints todoStarted as Todo harness rows between Think and Explore", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "先列待办再搜。", startedAtMs: 0 },
      {
        kind: "todoStarted",
        id: "ts1",
        todoId: "a",
        content: "定位案例业务对象与可用指标",
      },
      {
        kind: "todoStarted",
        id: "ts2",
        todoId: "b",
        content: "查案例明细样本",
      },
      {
        kind: "tool",
        id: "t1",
        callId: "t1",
        toolName: "builtin:read_file",
        argumentsJson: '{"path":"a.ts"}',
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 800,
      },
    ];
    const lines = buildStreamLines(items, 2_000, null, t, tn);
    expect(lines.filter((l) => l.kind === "todo-started").map((l) => (l.kind === "todo-started" ? l.content : ""))).toEqual([
      "定位案例业务对象与可用指标",
      "查案例明细样本",
    ]);
    expect(lines.map((l) => l.kind)).toEqual([
      "reasoning",
      "todo-panel-anchor",
      "todo-started",
      "todo-started",
      "tool-plain",
    ]);
  });

  it("synthhesizes the TodoPanel anchor from the first started step when update_todos is absent", () => {
    const anchor = { anchored: false };
    const items: RunItem[] = [
      { kind: "todoStarted", id: "ts1", todoId: "a", content: "定位案例业务对象", timestampMs: 0 },
    ];
    const lines = buildStreamLines(items, 2_000, null, t, tn, { todoPanelAnchor: anchor });
    expect(lines).toEqual([
      {
        key: "ts1-todo-panel",
        kind: "todo-panel-anchor",
        startedTodo: { todoId: "a", content: "定位案例业务对象" },
      },
      { key: "ts1", kind: "todo-started", content: "定位案例业务对象", todoId: "a" },
    ]);
    expect(anchor.anchored).toBe(true);
  });

  it("keeps one anchor per run when update_todos precedes the started steps", () => {
    const anchor = { anchored: false };
    const items: RunItem[] = [
      {
        kind: "tool",
        id: "t1",
        callId: "t1",
        toolName: "builtin:update_todos",
        argumentsJson: '{"todos":[{"id":"a","content":"step","status":"in_progress"}]}',
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 100,
      },
      { kind: "todoStarted", id: "ts1", todoId: "a", content: "step", timestampMs: 200 },
    ];
    const lines = buildStreamLines(items, 2_000, null, t, tn, { todoPanelAnchor: anchor });
    expect(lines.filter((l) => l.kind === "todo-panel-anchor")).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "todo-panel-anchor" });
    expect(lines[0]).not.toHaveProperty("startedTodo");
  });

  it("anchors TodoPanel only once per run when update_todos spans segments", () => {
    const anchor = { anchored: false };
    const tool = (id: string): RunItem => ({
      kind: "tool",
      id,
      callId: id,
      toolName: "builtin:update_todos",
      argumentsJson: "[]",
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 1,
      startedAtMs: 100,
    });
    const segA = buildStreamLines([tool("t1")], 2_000, null, t, tn, { todoPanelAnchor: anchor });
    const segB = buildStreamLines([tool("t2")], 2_000, null, t, tn, { todoPanelAnchor: anchor });
    expect(segA.filter((l) => l.kind === "todo-panel-anchor")).toHaveLength(1);
    expect(segB.filter((l) => l.kind === "todo-panel-anchor")).toHaveLength(0);
    expect(anchor.anchored).toBe(true);
  });

  it("skips subagent control tool rows including wait_subagent", () => {
    const items: RunItem[] = [
      {
        kind: "tool",
        id: "wait",
        callId: "wait",
        toolName: "builtin:wait_subagent",
        argumentsJson: '{"child_run_id":"child-1"}',
        state: "failed",
        output: "run failed before the tool finished",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 200,
      },
    ];
    const lines = buildStreamLines(items, 2_000, null, t, tn);
    expect(lines).toMatchObject([
      { kind: "subagent-control", failed: true, live: false },
    ]);
  });

  it("skips spawn subagent tool rows including async_subagent", () => {
    const items: RunItem[] = [
      {
        kind: "tool",
        id: "async",
        callId: "async",
        toolName: "builtin:async_subagent",
        argumentsJson: '{"kind":"explore","task":"audit"}',
        state: "ok",
        output: "[sub-agent child-1 (explore) Running]",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 100,
      },
    ];
    const lines = buildStreamLines(items, 2_000, null, t, tn);
    expect(lines).toHaveLength(0);
  });

  it("does not keep reasoning live while spawn_subagent is still running", () => {
    const allItems: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "delegate reads", startedAtMs: 0 },
      {
        kind: "tool",
        id: "spawn",
        callId: "spawn",
        toolName: "builtin:spawn_subagent",
        argumentsJson: '{"kind":"explore","task":"read files"}',
        state: "running",
        output: "[sub-agent child-9 (explore) Running]",
        outputBytes: 0,
        durationMs: 0,
        startedAtMs: 100,
      },
      {
        kind: "subagent",
        id: "sub",
        childRunId: "child-9",
        task: "read files",
        subagentKind: "explore",
        status: "executing",
        summaryLen: 0,
      },
    ];
    const lines = buildStreamLines([allItems[0]!], 2_000, null, t, tn, { allItems, terminal: false });
    expect(lines[0]).toMatchObject({ kind: "reasoning", live: false });
  });

  it("does not keep reasoning live after async spawn returns while child is still running", () => {
    const allItems: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "delegate explore", startedAtMs: 0 },
      {
        kind: "tool",
        id: "async",
        callId: "async",
        toolName: "builtin:async_subagent",
        argumentsJson: '{"kind":"explore","task":"audit repo"}',
        state: "ok",
        output: "[sub-agent child-42 (explore) Running]",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 100,
      },
    ];
    const lines = buildStreamLines([allItems[0]!], 2_000, null, t, tn, { allItems, terminal: false });
    expect(lines[0]).toMatchObject({ kind: "reasoning", live: false });
  });

  it("does not keep interim prose live when delegate work continues in the full run", () => {
    const allItems: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "plan merge", startedAtMs: 0 },
      { kind: "assistant", id: "a1", text: "Let me delegate to a subagent." },
      {
        kind: "tool",
        id: "spawn",
        callId: "spawn",
        toolName: "builtin:spawn_subagent",
        argumentsJson: '{"task":"audit"}',
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 100,
      },
      {
        kind: "subagent",
        id: "sub",
        childRunId: "child",
        task: "audit",
        subagentKind: "explore",
        status: "executing",
        summaryLen: 0,
      },
    ];
    const preDelegate = allItems.slice(0, 2);
    const lines = buildStreamLines(preDelegate, 2_000, null, t, tn, { allItems, terminal: false });
    expect(lines.every((l) => (l.kind === "reasoning" || l.kind === "interim" ? !l.live : true))).toBe(true);
    const blocks = buildActivityStreamBlocks(preDelegate, 2_000, null, t, tn, {
      allItems,
      terminal: false,
      mergeInterim: true,
    });
    const thought = blocks.find((b) => b.kind === "line" && (b.line.kind === "reasoning" || b.line.kind === "interim"));
    expect(thought?.kind === "line" && thought.line.kind === "reasoning" ? thought.line.live : undefined).toBe(false);
  });

  it("starts a second Explore after mid-turn assistant Think", () => {
    const read = (id: string, path: string, ms: number): RunItem => ({
      kind: "tool",
      id,
      callId: id,
      toolName: "builtin:read_file",
      argumentsJson: JSON.stringify({ path }),
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 1,
      startedAtMs: ms,
    });
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "先搜 mcp-router。", startedAtMs: 0 },
      read("t1", "mcp.json", 100),
      read("t2", "router.ts", 200),
      {
        kind: "assistant",
        id: "a1",
        text: "I have enough context. Let me read the remaining key sections to ground the answer.",
      },
      read("t3", "service.ts", 400),
      read("t4", "index.ts", 500),
    ];
    const blocks = buildActivityStreamBlocks(items, 2_000, "a1", t, tn, {
      omitFinalAssistant: false,
      terminal: false,
      appendOnly: false,
      mergeInterim: true,
    });
    const kinds = blocks.map((b) => (b.kind === "file-explore" ? "file-explore" : b.line.kind));
    expect(kinds).toEqual(["reasoning", "file-explore", "reasoning", "file-explore"]);
    const midThink = blocks[2];
    expect(midThink?.kind === "line" && midThink.line.text).toContain("Let me read the remaining key sections");
  });

  it("keeps two Explore groups after the final answer is omitted", () => {
    const read = (id: string, path: string, ms: number): RunItem => ({
      kind: "tool",
      id,
      callId: id,
      toolName: "builtin:read_file",
      argumentsJson: JSON.stringify({ path }),
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 1,
      startedAtMs: ms,
    });
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "先搜 mcp-router。", startedAtMs: 0 },
      read("t1", "mcp.json", 100),
      read("t2", "router.ts", 200),
      { kind: "assistant", id: "a-mid", text: "还要再读关键段落。" },
      read("t3", "service.ts", 400),
      read("t4", "index.ts", 500),
      { kind: "assistant", id: "a-final", text: "结论：照现有实现走。" },
    ];
    const blocks = buildActivityStreamBlocks(items, 2_000, "a-final", t, tn, {
      omitFinalAssistant: true,
      terminal: true,
      appendOnly: false,
      mergeInterim: true,
    });
    const kinds = blocks.map((b) => (b.kind === "file-explore" ? "file-explore" : b.line.kind));
    expect(kinds).toEqual(["reasoning", "file-explore", "reasoning", "file-explore"]);
  });

  it("shows post-explore planning prose as a live Think row", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "先搜 mcp-router。", startedAtMs: 0 },
      {
        kind: "tool",
        id: "t1",
        callId: "t1",
        toolName: "builtin:read_file",
        argumentsJson: '{"path":"mcp.json"}',
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 100,
      },
      {
        kind: "assistant",
        id: "a1",
        text: "I have enough context. Let me read the remaining key sections to ground the answer.",
      },
    ];
    const blocks = buildActivityStreamBlocks(items, 2_000, "a1", t, tn, {
      omitFinalAssistant: false,
      terminal: false,
      appendOnly: false,
      mergeInterim: true,
    });
    const thoughts = blocks.filter(
      (b) => b.kind === "line" && (b.line.kind === "reasoning" || b.line.kind === "interim"),
    );
    expect(thoughts.length).toBeGreaterThanOrEqual(2);
    const last = thoughts[thoughts.length - 1];
    expect(last?.kind === "line" && last.line.text).toContain("Let me read the remaining key sections");
    expect(last?.kind === "line" && last.line.live).toBe(true);
  });

  it("drops gateway empty-content protocol placeholders", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "查案例。", startedAtMs: 0 },
      {
        kind: "assistant",
        id: "a1",
        text: "[System: Empty message content sanitised to satisfy protocol]",
      },
    ];
    const lines = buildStreamLines(items, 2_000, null, t, tn);
    expect(lines.some((l) => l.kind === "interim")).toBe(false);
    expect(lines.map((l) => l.kind)).toEqual(["reasoning"]);
  });
});

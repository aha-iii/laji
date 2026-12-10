import { describe, expect, it } from "vitest";

import {
  latestUpdateTodosFromItems,
  parseUpdateTodosArguments,
  pickBestTodoSnapshot,
  pickTodoAnchorOwnerSegment,
  resolveTodoPanelRows,
  shouldSuppressTodoPanelAnchor,
  todoPanelAnchorSource,
  todosForUpdateToolPanel,
} from "@laji/ui/todo-panel-data";
import type { PlanItem, RunItem, ToolItem } from "@laji/client-core/shared/model";

describe("todo-panel-data", () => {
  it("parses update_todos tool arguments", () => {
    const json = JSON.stringify({
      todos: [{ id: "1", content: "明确审查范围", status: "in_progress" }],
    });
    expect(parseUpdateTodosArguments(json)).toEqual([
      { id: "1", content: "明确审查范围", status: "in_progress" },
    ]);
  });

  it("prefers run.todos over tool arguments", () => {
    const tool = {
      kind: "tool",
      id: "t1",
      callId: "c1",
      toolName: "builtin:update_todos",
      argumentsJson: '{"todos":[{"id":"1","content":"from tool","status":"pending"}]}',
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 0,
      startedAtMs: 0,
    } satisfies ToolItem;
    expect(
      todosForUpdateToolPanel(tool, [{ id: "1", content: "from run", status: "in_progress" }]),
    ).toEqual([{ id: "1", content: "from run", status: "in_progress" }]);
  });

  it("resolveTodoPanelRows synthesizes from todoStarted when run and tool lag", () => {
    expect(
      resolveTodoPanelRows([], [], { todoId: "a", content: "read OAuth controllers" }),
    ).toEqual([{ id: "a", content: "read OAuth controllers", status: "in_progress" }]);
  });

  it("pickBestTodoSnapshot prefers more completed steps", () => {
    expect(
      pickBestTodoSnapshot([
        [{ id: "1", content: "a", status: "pending" }],
        [
          { id: "1", content: "a", status: "completed" },
          { id: "2", content: "b", status: "in_progress" },
        ],
      ]),
    ).toEqual([
      { id: "1", content: "a", status: "completed" },
      { id: "2", content: "b", status: "in_progress" },
    ]);
  });

  it("latestUpdateTodosFromItems reads the newest update_todos tool row", () => {
    const items = [
      {
        kind: "tool",
        id: "t1",
        callId: "c1",
        toolName: "builtin:update_todos",
        argumentsJson: '{"todos":[{"id":"1","content":"step one","status":"completed"}]}',
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 0,
        startedAtMs: 0,
      },
      {
        kind: "tool",
        id: "t2",
        callId: "c2",
        toolName: "builtin:update_todos",
        argumentsJson: '{"todos":[{"id":"2","content":"step two","status":"in_progress"}]}',
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 0,
        startedAtMs: 1,
      },
    ] as const;
    expect(latestUpdateTodosFromItems(items)).toEqual([
      { id: "2", content: "step two", status: "in_progress" },
    ]);
  });

  it("falls back to tool arguments when run.todos is empty", () => {
    const tool = {
      kind: "tool",
      id: "t1",
      callId: "c1",
      toolName: "builtin:update_todos",
      argumentsJson: '{"todos":[{"id":"1","content":"from tool","status":"in_progress"}]}',
      state: "ok",
      output: "",
      outputBytes: 0,
      durationMs: 0,
      startedAtMs: 0,
    } satisfies ToolItem;
    expect(todosForUpdateToolPanel(tool, [])).toEqual([
      { id: "1", content: "from tool", status: "in_progress" },
    ]);
  });

  it("suppresses the inline anchor only when this feed renders the PlanCard", () => {
    const planTodos = [{ id: "1", content: "a", status: "in_progress" as const }];
    const plan = {
      kind: "plan",
      id: "plan-1",
      callId: "c1",
      planMarkdown: "# Title",
      decision: "approved",
      continuationRunId: null,
    } satisfies PlanItem;

    expect(shouldSuppressTodoPanelAnchor(planTodos, [plan])).toBe(true);
    // Plan build whose plan card lives in another stream segment: the anchor must stay.
    expect(
      shouldSuppressTodoPanelAnchor(planTodos, [
        { kind: "todoStarted", id: "ts1", todoId: "1", content: "a", timestampMs: 0 },
      ]),
    ).toBe(false);
    expect(shouldSuppressTodoPanelAnchor(undefined, [plan])).toBe(false);
    expect(shouldSuppressTodoPanelAnchor([], [plan])).toBe(false);
  });

  describe("pickTodoAnchorOwnerSegment", () => {
    const started = (id: string): RunItem => ({
      kind: "todoStarted",
      id,
      todoId: id,
      content: id,
      timestampMs: 0,
    });
    const finished = (id: string): RunItem => ({
      kind: "todoFinished",
      id,
      todoId: id,
      content: id,
      status: "completed",
      timestampMs: 0,
    });
    const outline: RunItem = { kind: "reasoning", id: "r1", text: "think", startedAtMs: 0 };

    it("gives the card to the first segment and lets duplicates be suppressed", () => {
      // 现场形状：第 1 步「开始」在段 1，跳步完成的两步痕迹落在段 2 —— 两段都想插同一张卡。
      const owner = pickTodoAnchorOwnerSegment([
        { key: "seg-1", items: [started("s1"), outline] },
        { key: "seg-2", items: [finished("s2"), finished("s3"), outline] },
      ]);
      expect(owner).toBe("seg-1");
    });

    it("returns null when no segment can anchor (fallback card owns it)", () => {
      expect(pickTodoAnchorOwnerSegment([{ key: "seg-1", items: [outline] }])).toBeNull();
      expect(pickTodoAnchorOwnerSegment([])).toBeNull();
    });

    it("skips answer-only segments when looking for the owner", () => {
      const owner = pickTodoAnchorOwnerSegment([
        { key: "seg-1", items: [outline] },
        { key: "seg-2", items: [finished("s2")] },
      ]);
      expect(owner).toBe("seg-2");
    });
  });

  describe("todoPanelAnchorSource", () => {
    const tool = (state: ToolItem["state"]): ToolItem => ({
      kind: "tool",
      id: `t-${state}`,
      callId: `c-${state}`,
      toolName: "builtin:update_todos",
      argumentsJson: '{"todos":[{"id":"1","content":"a","status":"in_progress"}]}',
      state,
      output: "",
      outputBytes: 0,
      durationMs: 0,
      startedAtMs: 0,
    });
    const todoStarted: RunItem = {
      kind: "todoStarted",
      id: "ts1",
      todoId: "1",
      content: "a",
      timestampMs: 0,
    };
    const plan: PlanItem = {
      kind: "plan",
      id: "plan-1",
      callId: "c1",
      planMarkdown: "# Title",
      decision: "approved",
      continuationRunId: null,
    };
    const planTodos = [{ id: "1", content: "a", status: "in_progress" as const }];

    it("reports the stream anchor once update_todos settled", () => {
      expect(todoPanelAnchorSource([tool("ok")])).toBe("stream");
      expect(todoPanelAnchorSource([tool("failed")])).toBe("stream");
      expect(todoPanelAnchorSource([todoStarted])).toBe("stream");
    });

    it("returns null while the tool row is still awaiting (no anchor is emitted)", () => {
      expect(todoPanelAnchorSource([tool("awaiting")])).toBeNull();
      expect(todoPanelAnchorSource([tool("running")])).toBeNull();
      expect(todoPanelAnchorSource([])).toBeNull();
      expect(todoPanelAnchorSource(undefined)).toBeNull();
    });

    it("reports the plan source only when the PlanCard is in this timeline", () => {
      expect(todoPanelAnchorSource([plan], planTodos)).toBe("plan");
      expect(todoPanelAnchorSource([todoStarted], planTodos)).toBe("stream");
      expect(todoPanelAnchorSource([plan], [])).toBeNull();
    });
  });
});

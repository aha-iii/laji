/**
 * Todos 卡片锚点回归：真实 run 的事件序列（update_todos ok → todoStarted → …）
 * 必须产出 todo-panel-anchor，否则整轮没有任务卡片（2026-10-17 用户实测回归）。
 */
import { describe, expect, it } from "vitest";

import { buildStreamLines } from "../../../packages/laji-ui/src/activity-stream-lines";
import { resolveTodoPanelRows } from "../../../packages/laji-ui/src/todo-panel-data";
import type { RunItem } from "../src/shared/model";

const t = (key: string): string => key;
const tn = (key: string, n: number): string => `${key}:${n}`;

function updateTodosTool(id: string, state: "ok" | "running", todos: unknown[]): RunItem {
  return {
    kind: "tool",
    id,
    callId: id,
    toolName: "builtin:update_todos",
    argumentsJson: JSON.stringify({ todos }),
    state,
    output: "",
    outputBytes: 0,
    durationMs: 10,
    startedAtMs: 1_000,
  } as RunItem;
}

const THREE_TODOS = [
  { id: "1", content: "读一下 package.json 的 scripts", status: "in_progress" },
  { id: "2", content: "找出测试命令", status: "pending" },
  { id: "3", content: "写出启动 dev 的命令", status: "pending" },
];

/** 截图那轮的序列：先 update_todos 落地，再 todoStarted。 */
function realSequence(): RunItem[] {
  return [
    updateTodosTool("t1", "ok", THREE_TODOS),
    {
      kind: "todoStarted",
      id: "ts1",
      todoId: "1",
      content: "读一下 package.json 的 scripts",
      timestampMs: 2_000,
    } as RunItem,
    {
      kind: "tool",
      id: "t2",
      callId: "t2",
      toolName: "builtin:read_file",
      argumentsJson: '{"path":"/proj/package.json"}',
      state: "ok",
      output: "{}",
      outputBytes: 2,
      durationMs: 5,
      startedAtMs: 3_000,
    } as RunItem,
  ];
}

describe("todo panel anchor on a real run sequence", () => {
  it("update_todos ok followed by todoStarted yields a todo-panel-anchor", () => {
    const lines = buildStreamLines(realSequence(), 10_000, null, t, tn);
    const anchors = lines.filter((l) => l.kind === "todo-panel-anchor");
    expect(anchors.length).toBe(1);
  });

  it("anchor comes before the todo-started row", () => {
    const lines = buildStreamLines(realSequence(), 10_000, null, t, tn);
    const anchorIdx = lines.findIndex((l) => l.kind === "todo-panel-anchor");
    const startedIdx = lines.findIndex((l) => l.kind === "todo-started");
    expect(anchorIdx).toBeGreaterThanOrEqual(0);
    expect(startedIdx).toBeGreaterThan(anchorIdx);
  });

  it("runTodos non-empty resolves panel rows for the anchor", () => {
    const rows = resolveTodoPanelRows(THREE_TODOS, realSequence());
    expect(rows.length).toBe(3);
  });

  it("SSR: TodoPanel renders a visible card for the real todos", async () => {
    const React = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { TodoPanel } = await import("../../../packages/laji-ui/src/components/TodoPanel");
    const html = renderToString(
      React.createElement(TodoPanel, {
        todos: THREE_TODOS,
        terminal: false,
        presentation: "harness",
      } as never),
    );
    expect(html).toContain("todos-harness-block");
    expect(html).toContain("读一下 package.json 的 scripts");
  }, 15_000);
});

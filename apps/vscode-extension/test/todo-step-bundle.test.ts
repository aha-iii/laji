import { describe, expect, it } from "vitest";

import type { StreamLineData } from "@laji/ui/activity-stream-group";
import { bundleTodoStepLines, todoStepActivePreview, todoStepBundleMeta } from "@laji/ui/todo-step-bundle";

const t = (key: string, vars?: Record<string, string | number>) => {
  if (key === "stream.todoStepRunningWrite") return `Writing ${vars?.file}`;
  if (key === "stream.todoStepRunningShell") return "Shell";
  return key;
};
const tn = (key: string, n: number) => {
  if (key === "stream.todoStepMetaWrites") return n === 1 ? "1 Write" : `${n} Write`;
  if (key === "stream.todoStepMetaShells") return n === 1 ? "1 Shell" : `${n} Shell`;
  return `${n} ${key}`;
};

describe("bundleTodoStepLines", () => {
  it("folds todo-started and following tools until next todo or non-tool row", () => {
    const lines: StreamLineData[] = [
      { key: "r1", kind: "reasoning", words: 1, text: "plan", live: false },
      { key: "ts1", kind: "todo-started", content: "step one", todoId: "a" },
      { key: "w1", kind: "tool-write", path: "a.ts", preview: "", failed: false, running: false, tool: {} as never },
      { key: "ts2", kind: "todo-started", content: "step two", todoId: "b" },
      { key: "p1", kind: "tool-plain", label: "Read", faded: false, failed: false, tool: {} as never },
    ];
    const out = bundleTodoStepLines(lines);
    expect(out.map((l) => l.kind)).toEqual(["reasoning", "todo-step-bundle", "todo-step-bundle"]);
    const b0 = out[1]!;
    expect(b0.kind === "todo-step-bundle" && b0.lines).toHaveLength(1);
    expect(b0.kind === "todo-step-bundle" && b0.content).toBe("step one");
    const b1 = out[2]!;
    expect(b1.kind === "todo-step-bundle" && b1.lines).toHaveLength(1);
  });

  it("absorbs everything until the next todo — tools AND Think/Note rows belong to the step", () => {
    const lines: StreamLineData[] = [
      { key: "ts1", kind: "todo-started", content: "step one", todoId: "a" },
      { key: "r1", kind: "reasoning", words: 1, text: "think", live: false },
      { key: "p1", kind: "tool-plain", label: "Read", faded: false, failed: false, tool: {} as never },
      { key: "n1", kind: "interim", words: 2, text: "note", live: false },
      { key: "c1", kind: "tool-cmd", label: "Shell", command: "npm test", failed: false, running: false, tool: {} as never },
      { key: "ts2", kind: "todo-started", content: "step two", todoId: "b" },
      { key: "p2", kind: "tool-plain", label: "Read", faded: false, failed: false, tool: {} as never },
    ];
    const out = bundleTodoStepLines(lines);
    expect(out.map((l) => l.kind)).toEqual(["todo-step-bundle", "todo-step-bundle"]);
    const b0 = out[0]!;
    expect(b0.kind === "todo-step-bundle" && b0.lines.map((l) => l.key)).toEqual(["r1", "p1", "n1", "c1"]);
    const b1 = out[1]!;
    expect(b1.kind === "todo-step-bundle" && b1.lines.map((l) => l.key)).toEqual(["p2"]);
  });

  it("absorbs a jump-stepped step's finish markers into the span they close", () => {
    // 模型跳步（pending → completed）时 reducer 补的终态行没有自己的开始行，也没有
    // 自己的工作：留在顶层就是一条孤立「已完成」（既与清单卡重复，展开又是空的）。
    // 它属于它前面那一段工作区间 —— 收进那个 bundle 当收尾。
    const lines: StreamLineData[] = [
      { key: "ts1", kind: "todo-started", content: "step one", todoId: "a" },
      { key: "w1", kind: "tool-write", path: "a.ts", preview: "", failed: false, running: false, tool: {} as never },
      { key: "tf2", kind: "todo-finished", content: "step two", todoId: "b", status: "completed" },
      { key: "tf3", kind: "todo-finished", content: "step three", todoId: "c", status: "completed" },
      { key: "ts2", kind: "todo-started", content: "step four", todoId: "d" },
      { key: "p1", kind: "tool-plain", label: "Read", faded: false, failed: false, tool: {} as never },
    ];
    const out = bundleTodoStepLines(lines);
    expect(out.map((l) => l.kind)).toEqual(["todo-step-bundle", "todo-step-bundle"]);
    const b0 = out[0]!;
    expect(b0.kind === "todo-step-bundle" && b0.lines.map((l) => l.key)).toEqual(["w1", "tf2", "tf3"]);
  });

  it("leaves the checklist anchor at top level instead of folding the card away", () => {
    const lines: StreamLineData[] = [
      { key: "ts1", kind: "todo-started", content: "step one", todoId: "a" },
      { key: "pa", kind: "todo-panel-anchor", tool: {} as never },
      { key: "p1", kind: "tool-plain", label: "Read", faded: false, failed: false, tool: {} as never },
    ];
    const out = bundleTodoStepLines(lines);
    expect(out.map((l) => l.kind)).toEqual(["todo-step-bundle", "todo-panel-anchor", "tool-plain"]);
  });

  it("builds meta counts for writes", () => {
    const lines: StreamLineData[] = [
      { key: "w1", kind: "tool-write", path: "a.ts", preview: "", failed: false, running: false, tool: {} as never },
      { key: "w2", kind: "tool-write", path: "b.ts", preview: "", failed: false, running: false, tool: {} as never },
    ];
    expect(todoStepBundleMeta(lines, t, tn)).toBe("2 Write");
  });

  it("keeps bundle live for active todo before nested tools", () => {
    const lines: StreamLineData[] = [
      { key: "ts1", kind: "todo-started", content: "step one", todoId: "plan-0" },
    ];
    const out = bundleTodoStepLines(lines, { activeTodoId: "plan-0" });
    expect(out[0]?.kind).toBe("todo-step-bundle");
    expect(out[0]?.kind === "todo-step-bundle" && out[0].live).toBe(true);
  });

  it("surfaces live write preview for step summary meta", () => {
    const lines: StreamLineData[] = [
      { key: "w1", kind: "tool-write", path: "demo/README.md", preview: "", failed: false, running: true, tool: {} as never },
    ];
    expect(todoStepActivePreview(lines, t)).toBe("Writing README.md");
  });

  it("titles a live shell step with the model's description before the command", () => {
    const tool = {
      toolName: "run_terminal",
      argumentsJson: JSON.stringify({ command: "$deadline = (Get-Date).AddMinutes(10)", description: "等待构建任务收尾" }),
    };
    const lines: StreamLineData[] = [
      { key: "s1", kind: "tool-wait", elapsedMs: 0, detail: "$deadline = (Get-Date)", tool: tool as never },
    ];
    expect(todoStepActivePreview(lines, t)).toBe("Shell · 等待构建任务收尾");
  });

  it("prefers the model's intent over the shell description", () => {
    const tool = {
      toolName: "run_terminal",
      intent: "跑构建",
      argumentsJson: JSON.stringify({ command: "npm run build", description: "等待构建任务收尾" }),
    };
    const lines: StreamLineData[] = [
      { key: "s1", kind: "tool-wait", elapsedMs: 0, detail: "npm run build", tool: tool as never },
    ];
    expect(todoStepActivePreview(lines, t)).toBe("Shell · 跑构建");
  });

  it("falls back to the command when the call carries neither intent nor description", () => {
    const tool = { toolName: "run_terminal", argumentsJson: JSON.stringify({ command: "npm test" }) };
    const lines: StreamLineData[] = [
      { key: "s1", kind: "tool-wait", elapsedMs: 0, detail: "npm test", tool: tool as never },
    ];
    expect(todoStepActivePreview(lines, t)).toBe("Shell · npm test");
  });
});

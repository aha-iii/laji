// 产物面板底部三块（对话资源 / 子智能体 / 后台任务）的取数回归。
//
// 这三块是「这一轮之外」的信息：用户带进来的文件、委派出去的子智能体、还在后台跑的
// 异步子任务与转后台的命令。取数错了，面板会把同一份文件列两遍、把已完成的子任务报成
// 后台在跑，或者把 `sym:` 这类上下文提示当成文件——这里逐条钉住。

import { describe, expect, it } from "vitest";

import type { RunMeta, RunView, SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import type { RunStatus } from "@laji/client-core/shared/events";
import { createRunView } from "@laji/client-core/shared/reducer";

import {
  collectSessionBackgroundTasks,
  collectSessionResources,
  collectSessionSubagents,
  subagentTitleOf,
} from "@laji/ui/session-context-model";

function run(
  id: string,
  status: RunStatus,
  items: RunView["items"] = [],
  explicitPaths: string[] = [],
): RunView {
  const meta: RunMeta = {
    runId: id,
    prompt: "",
    parentRunId: null,
    mode: null,
    modelId: null,
    explicitPaths,
    openFilesCount: 0,
    selection: null,
    createdAtMs: 0,
    replay: false,
  };
  const base = createRunView(meta, status);
  base.items = items;
  return base;
}

function spawnTool(args: Record<string, unknown>, toolName = "builtin:subagent"): ToolItem {
  return {
    kind: "tool",
    id: `t-${String(args.child_run_id ?? "0")}`,
    callId: `c-${String(args.child_run_id ?? "0")}`,
    toolName,
    argumentsJson: JSON.stringify(args),
    state: "ok",
    output: "",
    outputBytes: 0,
    durationMs: 1,
    startedAtMs: 1,
  };
}

function subagentRow(childRunId: string, status: RunStatus, task = "do work"): SubagentItem {
  return {
    kind: "subagent",
    id: `sub-${childRunId}`,
    childRunId,
    task,
    subagentKind: "general",
    status,
    summaryLen: 0,
  };
}

function shellTool(command: string, output: string): ToolItem {
  return {
    kind: "tool",
    id: `sh-${command}`,
    callId: `sc-${command}`,
    toolName: "builtin:run_terminal",
    argumentsJson: JSON.stringify({ command }),
    state: "ok",
    output,
    outputBytes: output.length,
    durationMs: 1,
    startedAtMs: 1,
  };
}

describe("collectSessionResources", () => {
  it("同一文件只留一次，位置跟最近那一轮走", () => {
    const runs = [
      run("r1", "completed", [], ["assets/a.png", "src/app.ts"]),
      run("r2", "completed", [], ["assets/a.png"]),
    ];
    const rows = collectSessionResources(runs);
    expect(rows.map((r) => r.path)).toEqual(["assets/a.png", "src/app.ts"]);
    expect(rows[0]).toMatchObject({ name: "a.png", dir: "assets/", runId: "r2" });
  });

  it("技能 wire 与符号提示不算文件", () => {
    const rows = collectSessionResources([
      run("r1", "completed", [], ["skill:code-review", "sym:buildFoo", "range:src/a.ts#1-3", "docs/x.md"]),
    ]);
    expect(rows.map((r) => r.path)).toEqual(["docs/x.md"]);
  });

  it("根目录文件没有目录前缀", () => {
    expect(collectSessionResources([run("r1", "completed", [], ["README.md"])])[0]).toMatchObject({
      name: "README.md",
      dir: "",
    });
  });
});

describe("collectSessionSubagents", () => {
  it("标题优先用 spawn 的 description，异步模式认工具名", () => {
    const rows = collectSessionSubagents([
      run("r1", "executing", [
        spawnTool({ task: "读一遍子系统", description: "梳理渲染层" }, "builtin:async_subagent"),
        subagentRow("c1", "executing", "读一遍子系统"),
      ]),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "梳理渲染层", mode: "async", live: true, childRunId: "c1" });
  });

  it("旧事件缺 mode 时算同步，已完成的不算运行中", () => {
    const rows = collectSessionSubagents([
      run("r1", "completed", [spawnTool({ task: "x" }), subagentRow("c1", "completed", "x")]),
    ]);
    expect(rows[0]).toMatchObject({ mode: "sync", live: false });
  });

  it("最近一轮排在前面", () => {
    const rows = collectSessionSubagents([
      run("r1", "completed", [subagentRow("c1", "completed")]),
      run("r2", "completed", [subagentRow("c2", "completed")]),
    ]);
    expect(rows.map((r) => r.childRunId)).toEqual(["c2", "c1"]);
  });
});

describe("collectSessionBackgroundTasks", () => {
  it("只收异步且仍在跑的子智能体", () => {
    const tasks = collectSessionBackgroundTasks([
      run("r1", "executing", [
        spawnTool({ task: "异步的", mode: "async" }),
        spawnTool({ task: "同步的" }),
        subagentRow("c1", "executing", "异步的"),
        subagentRow("c2", "executing", "同步的"),
      ]),
    ]);
    expect(tasks.filter((t) => t.kind === "subagent")).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ kind: "subagent", live: true, title: "异步的" });
  });

  it("转后台的命令即使 run 收尾也留在列表里，标题是命令本身", () => {
    const tasks = collectSessionBackgroundTasks([
      run("r1", "completed", [
        shellTool("npm run dev", "started\n(moved to background; the command keeps running)\n"),
      ]),
    ]);
    const shell = tasks.find((t) => t.kind === "shell");
    expect(shell).toMatchObject({ title: "npm run dev", detail: "npm run dev", live: false, runId: "r1" });
  });

  it("没转后台的命令不算后台任务", () => {
    const tasks = collectSessionBackgroundTasks([
      run("r1", "completed", [shellTool("ls", "a.ts\nb.ts\n")]),
    ]);
    expect(tasks).toHaveLength(0);
  });

  it("非 shell 工具的输出里带这句话也不算后台任务", () => {
    // 读源码/搜源码时自己会把这句话原文打出来，只看输出字面串会把它们误当后台在跑。
    const read = shellTool("unused", "SHELL_BACKGROUND_MARK = \"(moved to background\"");
    const tasks = collectSessionBackgroundTasks([
      run("r1", "completed", [{ ...read, toolName: "builtin:read_file" }]),
      run("r2", "completed", [{ ...read, toolName: "builtin:grep" }]),
    ]);
    expect(tasks).toHaveLength(0);
  });

  it("命令为空时不列：一行说不到点子上的后台任务只是噪声", () => {
    const tasks = collectSessionBackgroundTasks([
      run("r1", "executing", [
        { ...shellTool("  ", "(moved to background; the command keeps running)\n") },
      ]),
    ]);
    expect(tasks).toHaveLength(0);
  });
});

describe("subagentTitleOf", () => {
  it("多行任务只取首行并截断", () => {
    expect(subagentTitleOf("\n  第一行\n第二行")).toBe("第一行");
    expect(subagentTitleOf("x".repeat(80))).toHaveLength(48);
  });
});

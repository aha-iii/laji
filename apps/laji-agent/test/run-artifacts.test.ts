// 症状：Plan 模式 Run 结束了，用户知道「这轮交了一份计划」，但时间线上没有一个地方
// 能把这轮产出的文件列出来 / 点开 —— 只有末尾那张计划卡，且它讲的是「要不要批准」。
//
// 产物块补的就是这个空缺，它和「文件变更」并列但职责不同：
// - 文件变更回答「改了什么」（diff / 撤销 / 审查）；
// - 产物回答「去哪打开」（类型角标 + 文件名，点一下就是打开）。
// 因此同一个文件允许两边都出现 —— 这几条断言钉住的是清单内容与角标规则，不是去重。
import { describe, expect, it } from "vitest";

import type { PlanItem, RunItem } from "@laji/client-core/shared/model";
import {
  artifactBadge,
  artifactOwnerRunId,
  foldSubagentRuns,
  resolveRunArtifacts,
  resolveRunFiles,
} from "@laji/ui/run-artifacts";

const CALL_ID = "plan-call-1";

function planItem(overrides: Partial<PlanItem> = {}): PlanItem {
  return {
    kind: "plan",
    id: `plan:${CALL_ID}`,
    callId: CALL_ID,
    planMarkdown: "## Plan\n\n# 黄山一日\n\n- [ ] 出发",
    planPath: ".laji/plans/20261112-黄山一日.plan.md",
    decision: "pending",
    continuationRunId: null,
    ...overrides,
  };
}

const assistantItem: RunItem = { kind: "assistant", id: "a1", text: "结论：一日精华" };

describe("run artifacts", () => {
  it("lists the archived plan as a PLAN artifact", () => {
    const artifacts = resolveRunArtifacts([assistantItem, planItem()]);

    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      badge: "PLAN",
      name: "20261112-黄山一日.plan.md",
      path: ".laji/plans/20261112-黄山一日.plan.md",
    });
    // 打开计划要走计划面板，正文必须跟着一起带出去。
    expect(artifacts[0]?.plan?.markdown).toContain("黄山一日");
  });

  it("falls back to the plan title when an old daemon reports no planPath", () => {
    const artifacts = resolveRunArtifacts([planItem({ planPath: undefined })]);

    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.path).toBe("");
    expect(artifacts[0]?.name).toBe("黄山一日");
  });

  it("emits no artifact block for a run that produced nothing", () => {
    expect(resolveRunArtifacts([assistantItem])).toEqual([]);
  });

  it("badges files by extension, and plan archives as PLAN", () => {
    expect(artifactBadge(".laji/plans/20261112-黄山一日.plan.md")).toBe("PLAN");
    expect(artifactBadge("out/cat_viewer.html")).toBe("HTML");
    expect(artifactBadge("out/report.csv")).toBe("CSV");
    expect(artifactBadge("out/screenshot.png")).toBe("IMG");
    expect(artifactBadge("out/README")).toBe("FILE");
  });

  // 写盘通道收的是「能直接打开给人看」的东西：工具写出 `out/cat_viewer.html` 就占一格；
  // 日志这类打不开的不入列（它们只在「文件变更」里）。
  it("lists openable files written by tools and skips the rest", () => {
    const write = (path: string): RunItem => ({
      kind: "tool",
      id: `t-${path}`,
      callId: `call-${path}`,
      toolName: "builtin:write_file",
      argumentsJson: JSON.stringify({ path }),
      state: "ok",
      output: "written",
      outputBytes: 7,
      durationMs: 12,
      startedAtMs: 0,
    });

    const artifacts = resolveRunArtifacts([assistantItem, write("out/cat_viewer.html")]);
    expect(artifacts.map((artifact) => artifact.path)).toEqual(["out/cat_viewer.html"]);
    expect(artifacts[0]?.badge).toBe("HTML");
    expect(resolveRunArtifacts([write("out/run.log")])).toEqual([]);
  });

  // `.laji/scratch` 下建个验证页、依赖包里带的 readme.html 都是干活时的中间件，
  // 不该在产物行占一格；`/Users/…/out.mp4` 是用户指的产出，不能因为绝对路径就丢。
  it("drops internal-dir noise from the write channel but keeps absolute deliverables", () => {
    const write = (path: string): RunItem => ({
      kind: "tool",
      id: `t-${path}`,
      callId: `call-${path}`,
      toolName: "builtin:write_file",
      argumentsJson: JSON.stringify({ path }),
      state: "ok",
      output: "written",
      outputBytes: 1,
      durationMs: 1,
      startedAtMs: 0,
    });

    const paths = resolveRunArtifacts([
      write(".laji/scratch/20260228-probe/index.html"),
      write("./node_modules/pkg/readme.html"),
      write("/Users/someone/out/out.mp4"),
      write("产物/视频/a.mp4"),
    ]).map((artifact) => artifact.path);

    expect(paths).toEqual(["/Users/someone/out/out.mp4", "产物/视频/a.mp4"]);
  });

  // 变更行要能一眼看出这一轮对文件做了什么。工具名只能猜，FilesChanged 是权威结论。
  it("tags each changed file as created, modified or deleted", () => {
    const write = (toolName: string, path: string): RunItem => ({
      kind: "tool",
      id: `t-${path}`,
      callId: `call-${path}`,
      toolName,
      argumentsJson: JSON.stringify({ path }),
      state: "ok",
      output: "ok",
      outputBytes: 1,
      durationMs: 1,
      startedAtMs: 0,
    });

    const files = resolveRunFiles(
      [
        write("builtin:write_file", "src/new.ts"),
        write("builtin:apply_patch", "src/old.ts"),
        write("builtin:write_file", "src/edited.ts"),
      ],
      "run-1",
      [
        { path: "src/edited.ts", kind: "modified", addedLines: 2, removedLines: 1, previousPath: "" },
        { path: "src/gone.ts", kind: "deleted", addedLines: 0, removedLines: 12, previousPath: "" },
      ],
    );

    expect(files.map((file) => [file.name, file.kind])).toEqual([
      ["new.ts", "created"],
      ["old.ts", "modified"],
      // 写工具写不等于新建：FilesChanged 说改就是改。
      ["edited.ts", "modified"],
      ["gone.ts", "deleted"],
    ]);
  });
});

// 子智能体的写盘调用记在它自己的 run 上：屏幕上的时间线写着「design.md 已写好」，右栅却
// 说「这一轮没有产物」——因为「这一轮」只看父 run 的 items。下面钉住的是折叠后的归属。
function writeItem(path: string, callId: string): RunItem {
  return {
    kind: "tool",
    id: `t-${callId}`,
    callId,
    toolName: "builtin:write_file",
    argumentsJson: JSON.stringify({ path }),
    state: "ok",
    output: "written",
    outputBytes: 7,
    durationMs: 1,
    startedAtMs: 0,
  };
}

describe("subagent run subtree", () => {
  const turn = {
    runId: "turn-1",
    parentRunId: null,
    items: [writeItem(".specify/tasks/REQ-1/README.md", "parent-write")],
    changes: [],
    prompt: "帮我做一下这个需求",
    createdAtMs: 1,
  };
  const child = {
    runId: "child-1",
    parentRunId: "turn-1",
    subagent: true,
    items: [writeItem(".specify/tasks/REQ-1/design.md", "child-write")],
    changes: [],
    prompt: "任务：把设计文档落盘",
    createdAtMs: 2,
  };

  it("折进发起它的那一轮，子智能体的写盘才进得了「这一轮」", () => {
    const folded = foldSubagentRuns([turn, child]);

    expect(folded.map((run) => run.runId)).toEqual(["turn-1"]);
    expect(resolveRunArtifacts([...folded[0]!.items]).map((a) => a.path)).toEqual([
      ".specify/tasks/REQ-1/README.md",
      ".specify/tasks/REQ-1/design.md",
    ]);
  });

  it("递归折嵌套子 run，后写的排后面（同路径时后写的胜出）", () => {
    const grandchild = {
      runId: "grand-1",
      parentRunId: "child-1",
      subagent: true,
      items: [writeItem(".specify/tasks/REQ-1/README.md", "grand-write")],
      changes: [],
      createdAtMs: 3,
    };

    const folded = foldSubagentRuns([turn, child, grandchild]);

    expect(folded).toHaveLength(1);
    expect(folded[0]!.items.map((item) => (item as { callId: string }).callId)).toEqual([
      "parent-write",
      "child-write",
      "grand-write",
    ]);
    expect(artifactOwnerRunId([turn, child, grandchild], "grand-1")).toBe("turn-1");
  });

  it("没有子 run 时原样返回，不动人", () => {
    expect(foldSubagentRuns([turn])).toEqual([turn]);
  });
});

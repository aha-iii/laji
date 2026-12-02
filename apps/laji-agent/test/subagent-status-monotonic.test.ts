// 子代理卡片「僵尸转圈」的回归守护。
//
// 事故形态：子代理实际早已 completed（父流 subagentFinished 已到达），卡片却永久停在
// 「规划下一步…」。两个独立缺陷叠加：
//   1) 终态被非终态覆盖 —— 镜像子 run 的流断了、冻结在 executing，而合并状态时让镜像
//      无条件优先，于是父流到手的终态被抹掉（终态单调性缺失）。
//   2) 空内容伪造具体动作 —— 镜像 items 为空时 `deriveLiveRunActionFromItems` 恒返回
//      「规划下一步」，那是「有活动但没在跑工具」的推断，不是「镜像压根没收到东西」。
//
// 这里把两条不变式都钉住：终态是吸收态；内容缺失时界面只允许更不具体。

import { describe, expect, it } from "vitest";

import type { RunMeta, RunStatus, RunView, SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import { createRunView } from "@laji/client-core/shared/reducer";

import type { MessageKey } from "@laji/ui/i18n";
import { subtaskStreamLine } from "@laji/ui/run-stream-line";
import {
  enrichDelegateGroupWithChildRuns,
  resolveStatusMonotonic,
  resolveSubtaskRowStatus,
  segmentRunItemsForStream,
  type SpawnSubagentArgs,
  type SubagentDelegateGroup,
} from "@laji/ui/subagent-delegate-timeline";

const t = (key: MessageKey): string => key as string;

function run(id: string, status: RunStatus, items: RunView["items"] = [], parentRunId: string | null = null): RunView {
  const meta: RunMeta = {
    runId: id,
    prompt: "",
    parentRunId,
    mode: null,
    modelId: null,
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 0,
    replay: false,
  };
  const base = createRunView(meta, status);
  base.items = items;
  return base;
}

function spawnTool(childRunId: string, args: Partial<SpawnSubagentArgs> = {}): ToolItem {
  return {
    kind: "tool",
    id: `t-${childRunId}`,
    callId: `c-${childRunId}`,
    toolName: "builtin:subagent",
    argumentsJson: JSON.stringify({ kind: "general", task: "do work", ...args }),
    state: "ok",
    output: `[sub-agent ${childRunId} (general) Running]\nstarted`,
    outputBytes: 16,
    durationMs: 1,
    startedAtMs: 1,
  };
}

function subagentRow(childRunId: string, status: RunStatus): SubagentItem {
  return {
    kind: "subagent",
    id: `sub-${childRunId}`,
    childRunId,
    task: "do work",
    subagentKind: "general",
    status,
    summaryLen: 0,
  };
}

function delegateGroupOf(items: RunView["items"]): SubagentDelegateGroup {
  const delegate = segmentRunItemsForStream(items).find((seg) => seg.kind === "delegate");
  if (!delegate || delegate.kind !== "delegate") throw new Error("expected a delegate segment");
  return delegate.group;
}

function runningShell(): ToolItem {
  return {
    kind: "tool",
    id: "tool-shell",
    callId: "c-shell",
    toolName: "builtin:run_terminal",
    argumentsJson: JSON.stringify({ command: "npm test" }),
    state: "running",
    output: "",
    outputBytes: 0,
    durationMs: 0,
    startedAtMs: 1,
  };
}

describe("resolveStatusMonotonic", () => {
  it("终态一经确认即吸收，非终态不得把它拉回进行中", () => {
    // 僵尸卡的直接成因：父流终态 + 冻结的 executing 镜像。
    expect(resolveStatusMonotonic("completed", "executing")).toBe("completed");
    expect(resolveStatusMonotonic("completed", "created")).toBe("completed");
    expect(resolveStatusMonotonic("failed", "executing")).toBe("failed");
    expect(resolveStatusMonotonic("cancelled", "executing")).toBe("cancelled");
  });

  it("镜像终态与 item 终态都算数（两条通道任一先到即可）", () => {
    expect(resolveStatusMonotonic("executing", "completed")).toBe("completed");
    expect(resolveStatusMonotonic("executing", "failed")).toBe("failed");
    // 双方都终态时以镜像为准（镜像的 RunStatus 来自 daemon 对该子 run 的直接表述）。
    expect(resolveStatusMonotonic("cancelled", "completed")).toBe("completed");
  });

  it("双方都非终态时保持镜像的实时值", () => {
    expect(resolveStatusMonotonic("executing", "awaiting")).toBe("awaiting");
    expect(resolveStatusMonotonic("created", "executing")).toBe("executing");
    expect(resolveStatusMonotonic("executing", undefined)).toBe("executing");
  });
});

describe("resolveSubtaskRowStatus", () => {
  it("父流给了终态、镜像冻结在 executing 时仍显示完成", () => {
    expect(resolveSubtaskRowStatus(subagentRow("child-1", "completed"), run("child-1", "executing"))).toBe("completed");
  });

  it("镜像先到终态时即刻收敛（无需等父流）", () => {
    expect(resolveSubtaskRowStatus(subagentRow("child-1", "executing"), run("child-1", "completed"))).toBe("completed");
    expect(resolveSubtaskRowStatus(subagentRow("child-1", "executing"), run("child-1", "failed"))).toBe("failed");
  });

  it("镜像已结束但状态事件还没落地时按 endedAtMs 推断终态", () => {
    const ended = { ...run("child-1", "executing"), endedAtMs: 1_700_000_000_000 };
    expect(resolveSubtaskRowStatus(subagentRow("child-1", "executing"), ended)).toBe("completed");
  });

  it("无镜像时保留 item 状态，spawn 工具显式失败才覆盖为 failed", () => {
    const failedSpawn = { ...spawnTool("child-1"), state: "failed" as const, output: "spawn rejected" };
    expect(resolveSubtaskRowStatus(subagentRow("child-1", "executing"), undefined, failedSpawn)).toBe("failed");
    expect(resolveSubtaskRowStatus(subagentRow("child-1", "completed"), undefined, failedSpawn)).toBe("completed");
  });
});

describe("enrichDelegateGroupWithChildRuns", () => {
  it("镜像流冻结在 executing 不得抹掉父流 subagentFinished 给的终态", () => {
    const items: RunView["items"] = [spawnTool("child-1"), subagentRow("child-1", "completed")];
    const parent = run("parent", "executing", items);
    const frozenMirror = run("child-1", "executing", [], "parent");

    const enriched = enrichDelegateGroupWithChildRuns(delegateGroupOf(items), "parent", [parent, frozenMirror]);

    expect(enriched.subagents).toHaveLength(1);
    expect(enriched.subagents[0]!.status).toBe("completed");
    expect(resolveSubtaskRowStatus(enriched.subagents[0]!, frozenMirror)).toBe("completed");
  });

  it("镜像已经给了终态时同样收敛", () => {
    const items: RunView["items"] = [spawnTool("child-1"), subagentRow("child-1", "executing")];
    const parent = run("parent", "executing", items);
    const doneMirror = run("child-1", "completed", [], "parent");

    const enriched = enrichDelegateGroupWithChildRuns(delegateGroupOf(items), "parent", [parent, doneMirror]);

    expect(enriched.subagents[0]!.status).toBe("completed");
  });
});

describe("subtaskStreamLine（内容门禁）", () => {
  it("镜像还没有任何内容时不编造具体动作，退到中性表述", () => {
    const line = subtaskStreamLine(subagentRow("child-1", "executing"), run("child-1", "executing"), t, spawnTool("child-1"));
    expect(line).toBe("subagent.stream.running");
    expect(line).not.toBe("live.waitingModel");
  });

  it("主机已承认镜像失联时显式呈现，而不是假装在跟踪", () => {
    const desynced = { ...run("child-1", "executing"), mirrorDesynced: true };
    const line = subtaskStreamLine(subagentRow("child-1", "executing"), desynced, t, spawnTool("child-1"));
    expect(line).toBe("subagent.stream.desynced");
  });

  it("镜像确有内容时仍然给出具体动作", () => {
    const live = run("child-1", "executing", [runningShell()]);
    const line = subtaskStreamLine(subagentRow("child-1", "executing"), live, t, spawnTool("child-1"));
    expect(line).toContain("stream.runShell");
  });
});

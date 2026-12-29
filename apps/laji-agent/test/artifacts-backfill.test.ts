import { describe, expect, it } from "vitest";

import type { RunView } from "@laji/client-core/shared/model";

import { missingSubagentRunIds, pendingReplayRunIds } from "../src/renderer/artifacts-backfill";

function run(patch: Partial<RunView>): RunView {
  return {
    runId: "r1",
    status: "completed",
    items: [],
    lastSeq: 0,
    ...patch,
  } as unknown as RunView;
}

describe("pendingReplayRunIds", () => {
  it("终态且没有任何行的轮次要回放", () => {
    expect(pendingReplayRunIds([run({ runId: "a" })])).toEqual(["a"]);
  });

  it("正在跑的轮次不回放：本来就没有行可要", () => {
    expect(pendingReplayRunIds([run({ runId: "a", status: "executing" })])).toEqual([]);
  });

  it("已经有行的轮次不回放", () => {
    const withItems = run({ runId: "a", items: [{ seq: 1 }] as unknown as RunView["items"] });
    expect(pendingReplayRunIds([withItems])).toEqual([]);
  });

  it("水位推进过但行还在路上：不回放，免得和正在到的批次抢", () => {
    expect(pendingReplayRunIds([run({ runId: "a", lastSeq: 7 })])).toEqual([]);
  });

  it("没有 runId 的占位轮次跳过，且保持原顺序", () => {
    const ids = pendingReplayRunIds([
      run({ runId: "a" }),
      run({ runId: "" }),
      run({ runId: "c", status: "failed" }),
      run({ runId: "d", status: "cancelled" }),
    ]);
    expect(ids).toEqual(["a", "c", "d"]);
  });
});

// 子智能体的 run 是另一条 runId，历史会话只播种了对话轮次：不叫它，子智能体写的文件
// 永远不会进产物账本。
describe("missingSubagentRunIds", () => {
  const subagentItem = (childRunId: string) =>
    ({ kind: "subagent", id: `s:${childRunId}`, childRunId }) as unknown as RunView["items"][number];

  it("父轮次提过但列表里没有的子 run 要回放", () => {
    const ids = missingSubagentRunIds([
      run({ runId: "turn-1", items: [subagentItem("child-1"), subagentItem("child-2")] }),
      run({ runId: "child-2", items: [{ seq: 1 }] as unknown as RunView["items"] }),
    ]);
    expect(ids).toEqual(["child-1"]);
  });

  it("同一个子 run 被提过两次也只回放一次", () => {
    const ids = missingSubagentRunIds([
      run({ runId: "turn-1", items: [subagentItem("child-1")] }),
      run({ runId: "turn-2", items: [subagentItem("child-1")] }),
    ]);
    expect(ids).toEqual(["child-1"]);
  });
});

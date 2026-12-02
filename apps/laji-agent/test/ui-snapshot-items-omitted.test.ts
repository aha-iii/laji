import { describe, expect, it } from "vitest";

import type { ConversationState, RunItem, RunView } from "@laji/client-core/shared/model";
import { appReducer, initialState, type AppState } from "@laji/ui/state";

/**
 * `itemsOmitted` 的护栏：主机为省字节而空着的 `items`，绝不能变成渲染端的一轮空白。
 *
 * 主机侧只在「这一轮的行上次已经发过、摘要没变」时才省（见 `TimelineController.runsWithRedundantItems`），
 * 但这条链路任何一端推断错，用户看到的就是整轮消失 —— 所以渲染端自己再兜一次。
 */
function item(i: number): RunItem {
  return { kind: "reasoning", id: `think-${i}`, text: `t${i}`, startedAtMs: i } as RunItem;
}

function run(runId: string, items: RunItem[], lastSeq: number): RunView {
  return {
    runId,
    parentRunId: null,
    prompt: "task",
    mode: "auto",
    modelId: "m",
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 1,
    replay: false,
    status: "completed",
    items,
    metrics: null,
    error: null,
    lastSeq,
    endedAtMs: 2,
    streamError: null,
    mirrorDesynced: false,
    changes: null,
    restored: null,
    todos: [],
    contextBreakdown: null,
    queryRefined: null,
    lastCompaction: null,
  };
}

function withRuns(state: AppState, conversation: ConversationState): AppState {
  return appReducer(state, {
    type: "host",
    msg: { type: "snapshot", conversation, parentRunId: null },
  });
}

function itemsOf(state: AppState, runId: string): number {
  return state.conversation.runs.find((r) => r.runId === runId)?.items.length ?? -1;
}

describe("snapshot itemsOmitted", () => {
  it("keeps the rows the renderer already holds", () => {
    const loaded = withRuns(initialState, { runs: [run("R1", [item(1), item(2)], 2)] });
    expect(itemsOf(loaded, "R1")).toBe(2);

    const short = appReducer(loaded, {
      type: "host",
      msg: {
        type: "snapshot",
        conversation: { runs: [run("R1", [], 2)] },
        parentRunId: null,
        itemsOmitted: ["R1"],
      },
    });

    expect(itemsOf(short, "R1")).toBe(2);
  });

  it("restores rows even when the previous copy advertised no watermark", () => {
    // `lastSeq === 0` 是合并路径判断「已加载」的依据；这里它 purposely 为 0，
    // 好让这道兜底单独承担恢复责任 —— 少了它这一轮就变成空白。
    const loaded = withRuns(initialState, { runs: [run("R1", [item(1), item(2)], 0)] });
    expect(itemsOf(loaded, "R1")).toBe(2);

    const short = appReducer(loaded, {
      type: "host",
      msg: {
        type: "snapshot",
        conversation: { runs: [run("R1", [], 0)] },
        parentRunId: null,
        itemsOmitted: ["R1"],
      },
    });

    expect(itemsOf(short, "R1")).toBe(2);
  });
});

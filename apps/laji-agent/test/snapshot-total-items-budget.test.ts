import { describe, expect, it } from "vitest";

import type { ConversationState, RunItem, RunView } from "@laji/client-core/shared/model";

import {
  IPC_SNAPSHOT_MAX_BYTES,
  IPC_SNAPSHOT_MAX_TOTAL_ITEMS,
  buildSnapshotWithPages,
} from "../src/main/session-projection";

/**
 * 首屏总行数预算。
 *
 * 字节预算拦不住「行短但轮数多」的会话：20 轮 × 200 行原样进帧时，renderer 要处理和布局的是
 * 4000 行，实测进入会话耗时随之线性增长（4 轮 379ms、20 轮 914ms，其中一次 649ms 主线程冻结）。
 * 这里钉住「整帧带行的总量 ≤ 预算（加上 rails 保护的最新完成轮）」以及被清空轮次的形态。
 */
function item(i: number): RunItem {
  return { kind: "assistant", id: `a-${i}`, text: `row ${i}` };
}

function run(runId: string, items: number, status: RunView["status"] = "completed"): RunView {
  return {
    runId,
    parentRunId: null,
    prompt: `turn ${runId}`,
    mode: "ask",
    modelId: "anthropic/claude-sonnet-4-5",
    explicitPaths: [],
    openFilesCount: 0,
    selection: null,
    createdAtMs: 1,
    replay: true,
    status,
    items: Array.from({ length: items }, (_, i) => item(i)),
    metrics: null,
    error: null,
    lastSeq: items * 2,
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

function conversation(runCount: number, itemsPerRun: number): ConversationState {
  return {
    runs: Array.from({ length: runCount }, (_, i) =>
      run(`run-${i}`, itemsPerRun, i === runCount - 1 ? "executing" : "completed"),
    ),
  };
}

describe("snapshot total-items budget", () => {
  it("caps the rows a single frame ships for a many-turn session", () => {
    const built = buildSnapshotWithPages(conversation(20, 200), 200, 100, IPC_SNAPSHOT_MAX_BYTES);
    const rows = built.conversation.runs.reduce((sum, r) => sum + r.items.length, 0);

    // 预算 + rails 保护的最新完成轮（≤ 每轮上限）。
    expect(rows).toBeLessThanOrEqual(IPC_SNAPSHOT_MAX_TOTAL_ITEMS + 200);
    expect(built.droppedRunIds.length).toBeGreaterThan(0);
  });

  it("keeps the newest turns readable and clears the older ones whole", () => {
    const built = buildSnapshotWithPages(conversation(20, 200), 200, 100, IPC_SNAPSHOT_MAX_BYTES);
    const runs = built.conversation.runs;
    const newest = runs[runs.length - 1]!;
    expect(newest.items.length).toBe(200);

    for (const runId of built.droppedRunIds) {
      const cleared = runs.find((r) => r.runId === runId)!;
      // 清空 = 渲染端读作「还没读过的一轮」，懒加载据此整轮重取。
      expect(cleared.items).toHaveLength(0);
      expect(cleared.lastSeq).toBe(0);
    }
    expect(built.pages.every((page) => !built.droppedRunIds.includes(page.runId))).toBe(true);
  });

  it("does not trim rows when the caller passes no budget (lazy history off)", () => {
    const built = buildSnapshotWithPages(
      conversation(20, 200),
      200,
      100,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    );
    // 关掉懒加载时清空没有回补路径（那一轮会永久空白），所以两个预算都必须放开。
    expect(built.droppedRunIds).toHaveLength(0);
    expect(built.conversation.runs.reduce((sum, r) => sum + r.items.length, 0)).toBe(4000);
  });

  it("leaves a short session untouched", () => {
    const built = buildSnapshotWithPages(conversation(3, 50), 200, 100, IPC_SNAPSHOT_MAX_BYTES);
    expect(built.droppedRunIds).toHaveLength(0);
    expect(built.conversation.runs.reduce((sum, r) => sum + r.items.length, 0)).toBe(150);
  });
});

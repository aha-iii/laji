import { describe, expect, it } from "vitest";

import { filterHiddenRunItems } from "@laji/ui/activity-stream-pipeline";
import type { MemoryWrittenItem } from "@laji/client-core/shared/model";

function memoryItem(id: string): MemoryWrittenItem {
  return {
    kind: "memoryWritten",
    id,
    action: "write",
    outcome: "written",
    note: "测试记忆",
    entryId: `e-${id}`,
    reason: "",
  };
}

function compactItem(id: string) {
  return {
    kind: "contextCompacted" as const,
    id,
    beforeTokens: 100_000,
    afterTokens: 30_000,
    messagesBefore: 100,
    messagesAfter: 10,
    summarizedByModel: true,
  };
}

function toolItem(id: string) {
  return {
    kind: "tool" as const,
    id,
    toolName: "builtin:read_page",
    callId: `c-${id}`,
    state: "ok" as const,
    argumentsJson: "{}",
    output: "",
    outputBytes: 0,
    durationMs: 1,
    startedAtMs: 0,
  };
}

/**
 * 回归：活动流有两条渲染路径（主时间线 streamItems + interleavedChunks），
 * 过滤必须做成源头纯函数，否则问答/计划卡之间的 Memory/压缩行会绕过设置开关。
 */
describe("filterHiddenRunItems", () => {
  const items = [toolItem("t1"), memoryItem("m1"), compactItem("c1"), toolItem("t2")];

  it("keeps everything when both toggles are on", () => {
    expect(filterHiddenRunItems(items, true, true)).toHaveLength(4);
  });

  it("hides memory rows only", () => {
    const out = filterHiddenRunItems(items, false, true);
    expect(out.map((i) => i.id)).toEqual(["t1", "c1", "t2"]);
  });

  it("hides compact rows only", () => {
    const out = filterHiddenRunItems(items, true, false);
    expect(out.map((i) => i.id)).toEqual(["t1", "m1", "t2"]);
  });

  it("hides both kinds when both toggles are off", () => {
    const out = filterHiddenRunItems(items, false, false);
    expect(out.map((i) => i.id)).toEqual(["t1", "t2"]);
  });

  it("does not mutate the input array", () => {
    const snapshot = [...items];
    filterHiddenRunItems(items, false, false);
    expect(items).toEqual(snapshot);
  });
});

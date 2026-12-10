import { describe, expect, it } from "vitest";

import { groupRunItems, lastAssistantId } from "../../../packages/laji-ui/src/group-run-items";
import type { RunItem } from "../src/shared/model";

describe("groupRunItems", () => {
  it("merges reasoning, tools and interim assistant into one work phase", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "plan" },
      { kind: "tool", id: "t1", callId: "c1", toolName: "read", argumentsJson: "{}", state: "ok", output: "", outputBytes: 0, durationMs: 1 },
      { kind: "assistant", id: "a1", text: "draft" },
      { kind: "assistant", id: "a2", text: "final answer" },
    ];
    expect(lastAssistantId(items)).toBe("a2");
    const units = groupRunItems(items);
    expect(units).toHaveLength(2);
    expect(units[0]).toMatchObject({ kind: "work-phase", id: "r1" });
    if (units[0]?.kind === "work-phase") {
      expect(units[0].segments.map((s) => s.kind)).toEqual(["reasoning", "tool", "assistant"]);
    }
    expect(units[1]).toMatchObject({ kind: "item", item: { id: "a2" } });
  });

  it("keeps mid-run file writes inside the work phase", () => {
    const items: RunItem[] = [
      { kind: "reasoning", id: "r1", text: "plan" },
      { kind: "tool", id: "t1", callId: "c1", toolName: "write", argumentsJson: "{}", state: "ok", output: "", outputBytes: 0, durationMs: 1 },
      { kind: "filesChanged", id: "f1", files: [], checkpointId: "cp1", isSummary: false },
      { kind: "reasoning", id: "r2", text: "more" },
      { kind: "assistant", id: "a1", text: "final answer" },
    ];
    const units = groupRunItems(items);
    expect(units).toHaveLength(2);
    if (units[0]?.kind === "work-phase") {
      expect(units[0].segments.map((s) => s.kind)).toEqual(["reasoning", "tool", "files-changed", "reasoning"]);
    }
  });
});

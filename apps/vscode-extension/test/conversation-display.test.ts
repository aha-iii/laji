import { describe, expect, it } from "vitest";

import type { RunItem } from "../src/shared/model";
import { RUN_ITEMS_WINDOW, visibleRunItemsForDisplay } from "../../../packages/laji-ui/src/components/Conversation";

function tool(id: string): RunItem {
  return {
    kind: "tool",
    id,
    callId: id,
    toolName: "builtin:grep",
    argumentsJson: "{}",
    state: "ok",
    output: "",
    outputBytes: 0,
    durationMs: 1,
    startedAtMs: 0,
  };
}

describe("visibleRunItemsForDisplay", () => {
  it("keeps the full timeline while the run is live even beyond RUN_ITEMS_WINDOW", () => {
    const items = Array.from({ length: RUN_ITEMS_WINDOW + 20 }, (_, i) => tool(`t-${i}`));
    const { visible, hiddenCount } = visibleRunItemsForDisplay(items, false, 0);
    expect(visible).toHaveLength(items.length);
    expect(visible[0]?.id).toBe("t-0");
    expect(hiddenCount).toBe(0);
  });

  it("keeps the full timeline after the run has ended", () => {
    const items = Array.from({ length: RUN_ITEMS_WINDOW + 5 }, (_, i) => tool(`t-${i}`));
    const { visible, hiddenCount } = visibleRunItemsForDisplay(items, true, 0);
    expect(visible).toHaveLength(items.length);
    expect(visible[0]?.id).toBe("t-0");
    expect(hiddenCount).toBe(0);
  });
});

import { describe, expect, it } from "vitest";

import { collectWriteToolEntries } from "../../../packages/laji-ui/src/collect-write-tools";
import { writeTool } from "./activity-stream-fixtures";

describe("collectWriteToolEntries", () => {
  it("returns completed write tools in path order, last write wins", () => {
    const items = [
      writeTool("t1", "main.rs", { content: "a\n", preview: "--- a/main.rs\n+++ b/main.rs\n@@\n-a\n+b\n" }),
      writeTool("t2", "task.toml", { content: "id = 1\n" }),
      writeTool("t3", "main.rs", { content: "b\n", preview: "--- a/main.rs\n+++ b/main.rs\n@@\n-b\n+c\n" }),
    ];

    const entries = collectWriteToolEntries(items);
    expect(entries.map((e) => e.path)).toEqual(["/proj/main.rs", "/proj/task.toml"]);
    expect(entries[0]!.callId).toBe("t3");
    expect(entries[1]!.callId).toBe("t2");
  });

  it("skips running and awaiting write tools", () => {
    const items = [
      writeTool("t1", "a.ts", { state: "running" }),
      writeTool("t2", "b.ts", { state: "awaiting", preview: "diff" }),
      writeTool("t3", "c.ts", { state: "ok" }),
    ];

    expect(collectWriteToolEntries(items)).toHaveLength(1);
    expect(collectWriteToolEntries(items)[0]!.path).toBe("/proj/c.ts");
  });
});

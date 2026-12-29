import { describe, expect, it } from "vitest";

import { groupFileExploreLines, type StreamLineData } from "@laji/ui/activity-stream-group";
import type { ToolItem } from "@laji/client-core/shared/model";

function tool(partial: Pick<ToolItem, "id" | "toolName" | "argumentsJson"> & Partial<ToolItem>): ToolItem {
  return {
    kind: "tool",
    callId: partial.id,
    state: partial.state ?? "ok",
    output: partial.output ?? "",
    outputBytes: new TextEncoder().encode(partial.output ?? "").length,
    startedAtMs: 0,
    durationMs: 1,
    ...partial,
  };
}

function readDone(key: string, path: string): StreamLineData {
  return {
    key,
    kind: "tool-plain",
    label: "Read",
    path,
    faded: true,
    failed: false,
    tool: tool({
      id: key,
      toolName: "builtin:read_file",
      argumentsJson: JSON.stringify({ path }),
    }),
  };
}

function mcpRunning(key: string, toolName: string): StreamLineData {
  return {
    key,
    kind: "tool-running",
    label: "MCP",
    tool: tool({
      id: key,
      toolName,
      argumentsJson: '{"logicalname":"case"}',
      state: "running",
    }),
  };
}

describe("groupFileExploreLines running MCP", () => {
  it("folds a running MCP into the same Explore group as the preceding read", () => {
    const blocks = groupFileExploreLines([
      readDone("r1", "da_list_objects.json"),
      mcpRunning("m1", "mcp:recloud-mcpap6-serviceone:da_compute_metric"),
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "file-explore", live: true });
    if (blocks[0]?.kind !== "file-explore") throw new Error("expected explore group");
    expect(blocks[0].lines.map((l) => l.key)).toEqual(["r1", "m1"]);
  });

  it("does not leave a running MCP as a standalone row after explore reads", () => {
    const blocks = groupFileExploreLines([
      readDone("r1", "da_list_objects.json"),
      readDone("r2", "da_list_metrics.json"),
      mcpRunning("m1", "mcp:recloud-mcpap6-serviceone:da_aggregate"),
    ]);
    expect(blocks.some((b) => b.kind === "line")).toBe(false);
    expect(blocks).toHaveLength(1);
  });
});

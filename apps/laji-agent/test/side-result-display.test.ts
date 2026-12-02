import { describe, expect, it } from "vitest";

import type { ToolItem } from "@laji/client-core/shared/model";
import { buildHarnessStreamModel } from "@laji/ui/harness-stream-kind";
import { sideResultTargetLabel } from "@laji/ui/side-result-display";
import type { StreamLineData } from "@laji/ui/activity-stream-group";

const t = (key: string, vars?: Record<string, string | number>) => {
  if (key === "stream.sideResultTargetNamed" && vars?.name) {
    return `${vars.name}查询返回`;
  }
  const table: Record<string, string> = {
    "stream.sideResultTarget": "查询返回",
    "stream.sideResultReadVerb": "读结果",
    "stream.sideResultReadingVerb": "正在读结果",
    "stream.sideResultSegmentHuman": `第 ${vars?.page ?? 0} 段 · ${vars?.size ?? ""}`,
    "stream.sideResultChunkChars": `${vars?.n} 字`,
  };
  return table[key] ?? key;
};

function mcpTool(partial: Partial<ToolItem> & Pick<ToolItem, "id" | "callId">): ToolItem {
  return {
    kind: "tool",
    toolName: "mcp:recloud:da_list_objects",
    argumentsJson: "{}",
    output: "",
    state: "ok",
    outputBytes: 0,
    durationMs: 1,
    startedAtMs: 0,
    ...partial,
  };
}

describe("sideResultTargetLabel", () => {
  it("uses entity from prior MCP args", () => {
    const prior = [
      mcpTool({
        id: "m1",
        callId: "c1",
        argumentsJson: '{"entity":"案例","PageIndex":1}',
        output: "[side output persisted: 100000 bytes total]",
      }),
    ];
    expect(sideResultTargetLabel(undefined, prior, t)).toBe("案例查询返回");
  });

  it("falls back to MCP tool short name without entity/query", () => {
    const prior = [
      mcpTool({
        id: "m1",
        callId: "c1",
        argumentsJson: '{"PageIndex":1}',
        toolName: "mcp:recloud:da_list_objects",
      }),
    ];
    expect(sideResultTargetLabel(undefined, prior, t)).toBe("da_list_objects查询返回");
  });

  it("prefers side_evidence.origin_label on read tool over MCP scan", () => {
    const prior = [
      mcpTool({
        id: "m1",
        callId: "c1",
        argumentsJson: '{"entity":"案例"}',
      }),
    ];
    const read: ToolItem = {
      kind: "tool",
      id: "r1",
      callId: "c2",
      toolName: "builtin:read_tool_artifact",
      argumentsJson: '{"path":".laji/tool-results/s/c1.txt","offset":0,"limit":8000}',
      output: "[]",
      state: "ok",
      outputBytes: 2,
      durationMs: 1,
      startedAtMs: 1,
      sideEvidence: { bundleId: "c1", artifactRelPath: ".laji/tool-results/s/c1.txt", totalBytes: 0, originLabel: "定制标签" },
    };
    expect(sideResultTargetLabel(read, prior, t)).toBe("定制标签查询返回");
  });

  it("falls back to 查询返回 without MCP context", () => {
    expect(sideResultTargetLabel(undefined, [], t)).toBe("查询返回");
  });
});

describe("buildHarnessStreamModel read_tool_artifact", () => {
  it("shows 读结果 and named target in harness row", () => {
    const prior = [
      mcpTool({
        id: "m1",
        callId: "c1",
        argumentsJson: '{"entity":"案例"}',
        output: "[side output persisted: 64000 bytes total]",
      }),
    ];
    const line: StreamLineData = {
      key: "k1",
      kind: "tool-plain",
      label: "read_tool_artifact",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "r1",
        callId: "c2",
        toolName: "builtin:read_tool_artifact",
        argumentsJson:
          '{"path":".laji/tool-results/sess/c1.txt","offset":0,"limit":32768}',
        output: "[...]",
        state: "ok",
        outputBytes: 100,
        durationMs: 2,
        startedAtMs: 2,
      },
    };
    const model = buildHarnessStreamModel(line, t, { priorTools: prior });
    expect(model?.verb).toBe("读结果");
    expect(model?.name).toBe("案例查询返回");
    expect(model?.linkLead).toBe("side_result");
  });
});

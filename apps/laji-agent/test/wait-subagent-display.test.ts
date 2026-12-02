import { describe, expect, it } from "vitest";

import type { RunItem, ToolItem } from "@laji/client-core/shared/model";
import { buildWaitSubagentHarnessModel } from "@laji/ui/harness-stream-kind";
import {
  parseWaitSubagentOutput,
  resolveWaitSubagentTarget,
  waitSubagentOutcome,
} from "@laji/ui/wait-subagent-display";

function waitTool(partial: Partial<ToolItem> & Pick<ToolItem, "state" | "output">): ToolItem {
  return {
    kind: "tool",
    id: "wait-1",
    callId: "wait-1",
    toolName: "builtin:wait_subagent",
    argumentsJson: JSON.stringify({ child_run_id: "child-1" }),
    outputBytes: 0,
    durationMs: 1,
    startedAtMs: 0,
    ...partial,
  };
}

describe("parseWaitSubagentOutput", () => {
  it("reads header status and summary", () => {
    const parsed = parseWaitSubagentOutput(
      "[sub-agent child-1 (explore) Completed]\nJWT is decoded without verify.",
    );
    expect(parsed).toEqual({
      childRunId: "child-1",
      statusToken: "Completed",
      summary: "JWT is decoded without verify.",
    });
  });
});

describe("waitSubagentOutcome", () => {
  it("is running while the tool is in flight", () => {
    expect(waitSubagentOutcome(waitTool({ state: "running", output: "" }))).toBe("running");
  });

  it("maps Completed header to completed", () => {
    expect(
      waitSubagentOutcome(
        waitTool({ state: "ok", output: "[sub-agent child-1 (explore) Completed]\nok" }),
      ),
    ).toBe("completed");
  });

  it("maps Failed header and tool failed state", () => {
    expect(
      waitSubagentOutcome(
        waitTool({ state: "failed", output: "[sub-agent child-1 (explore) Failed]\nbombed" }),
      ),
    ).toBe("failed");
  });

  it("maps timeout token in body", () => {
    expect(
      waitSubagentOutcome(waitTool({ state: "ok", output: "[sub-agent child-1 (explore) Timeout]\nstill running" })),
    ).toBe("timeout");
  });
});

describe("resolveWaitSubagentTarget", () => {
  it("uses expert id from the matching spawn tool", () => {
    const items: RunItem[] = [
      {
        kind: "tool",
        id: "spawn-1",
        callId: "spawn-1",
        toolName: "builtin:subagent",
        argumentsJson: JSON.stringify({
          mode: "async",
          agent: "security-auditor",
          task: "audit mcp-router auth",
        }),
        state: "ok",
        output: "[sub-agent child-1 (explore) Running]",
        outputBytes: 0,
        durationMs: 1,
        startedAtMs: 0,
      },
    ];
    const target = resolveWaitSubagentTarget(
      waitTool({ state: "ok", output: "[sub-agent child-1 (explore) Completed]\ndone" }),
      items,
      "子任务",
    );
    expect(target).toEqual({ childRunId: "child-1", targetName: "Security Auditor" });
  });

  it("falls back when spawn is missing", () => {
    const target = resolveWaitSubagentTarget(
      waitTool({ state: "ok", output: "" }),
      [],
      "子任务",
    );
    expect(target).toEqual({ childRunId: "child-1", targetName: "子任务" });
  });
});

describe("buildWaitSubagentHarnessModel", () => {
  it("renders 等待 · Subagent · name", () => {
    expect(
      buildWaitSubagentHarnessModel({
        tagLabel: "等待",
        kindLabel: "Subagent",
        name: "Security Auditor",
        meta: "已完成",
        live: false,
      }),
    ).toMatchObject({
      cat: "wait",
      tagLabel: "等待",
      verb: "Subagent",
      name: "Security Auditor",
      meta: "已完成",
    });
  });
});

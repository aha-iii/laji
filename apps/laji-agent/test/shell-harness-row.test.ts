import { describe, expect, it } from "vitest";

import type { ToolItem } from "@laji/client-core/shared/model";
import { buildHarnessStreamModel, buildShellHarnessHeadModel } from "@laji/ui/harness-stream-kind";
import type { StreamLineData } from "@laji/ui/activity-stream-group";

const t = (key: string) => key;

function shellTool(partial: Partial<ToolItem> = {}): ToolItem {
  return {
    kind: "tool",
    id: "s1",
    callId: "c1",
    toolName: "builtin:run_terminal",
    argumentsJson: "{}",
    output: "ok",
    state: "ok",
    outputBytes: 2,
    durationMs: 10,
    startedAtMs: 1,
    ...partial,
  };
}

const DESCRIPTION = "类型检查 laji-ui，确认改动没破坏编译";
const MULTI_LINE_COMMAND = "Set-Location packages/laji-ui\nnpm run typecheck";

describe("shell harness row label", () => {
  it("shows args.description as the row text for a finished shell call", () => {
    const line: StreamLineData = {
      key: "l1",
      kind: "tool-cmd",
      detail: "",
      failed: false,
      tool: shellTool({
        argumentsJson: JSON.stringify({ command: MULTI_LINE_COMMAND, description: DESCRIPTION }),
      }),
    };
    const model = buildHarnessStreamModel(line, t);
    expect(model?.name).toBe(DESCRIPTION);
    expect(model?.why).toBeUndefined();
  });

  it("shows args.description for a still-running shell call", () => {
    const line: StreamLineData = {
      key: "l2",
      kind: "tool-running",
      label: "run_terminal",
      tool: shellTool({
        argumentsJson: JSON.stringify({ command: MULTI_LINE_COMMAND, description: DESCRIPTION }),
      }),
    };
    const model = buildHarnessStreamModel(line, t);
    expect(model?.name).toBe(DESCRIPTION);
  });

  it("falls back to the command when the call has no description", () => {
    const line: StreamLineData = {
      key: "l3",
      kind: "tool-cmd",
      detail: "",
      failed: false,
      tool: shellTool({ argumentsJson: JSON.stringify({ command: MULTI_LINE_COMMAND }) }),
    };
    const model = buildHarnessStreamModel(line, t);
    expect(model?.name).toBe(MULTI_LINE_COMMAND);
  });

  it("falls back to the command when a running shell call has no description", () => {
    const line: StreamLineData = {
      key: "l4",
      kind: "tool-running",
      label: "run_terminal",
      tool: shellTool({ argumentsJson: JSON.stringify({ command: MULTI_LINE_COMMAND }) }),
    };
    const model = buildHarnessStreamModel(line, t);
    expect(model?.name).toBe(MULTI_LINE_COMMAND);
    expect(model?.why).toBeUndefined();
  });

  it("treats a whitespace-only description as missing on both build paths", () => {
    const args = JSON.stringify({ command: MULTI_LINE_COMMAND, description: "   " });
    const finished: StreamLineData = {
      key: "l5",
      kind: "tool-cmd",
      detail: "",
      failed: false,
      tool: shellTool({ argumentsJson: args }),
    };
    const running: StreamLineData = {
      key: "l6",
      kind: "tool-running",
      label: "run_terminal",
      tool: shellTool({ argumentsJson: args }),
    };
    expect(buildHarnessStreamModel(finished, t)?.name).toBe(MULTI_LINE_COMMAND);
    expect(buildHarnessStreamModel(running, t)?.name).toBe(MULTI_LINE_COMMAND);
    expect(buildShellHarnessHeadModel("dir", { live: false, description: "   " }).name).toBe("dir");
  });

  it("buildShellHarnessHeadModel prefers the description, else the command", () => {
    expect(buildShellHarnessHeadModel("dir", { live: false, description: DESCRIPTION }).name).toBe(
      DESCRIPTION,
    );
    expect(buildShellHarnessHeadModel("dir", { live: false }).name).toBe("dir");
  });
});

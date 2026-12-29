// 审批浮窗 / toast 的头部只能出现可读的工具短名；`mcp:<server>:<tool>` 线名只进 tooltip。
import type { ApprovalInfo } from "@laji/client-core/shared/model";
import { buildApprovalHarnessModel } from "@laji/ui/approval-harness-model";
import { describe, expect, it } from "vitest";

const t = (key: string) => `[${key}]`;

function approval(toolName: string): ApprovalInfo {
  return {
    callId: "call-1",
    toolName,
    argumentsJson: "{}",
    reason: "",
    preview: "",
    decision: "pending",
  };
}

describe("buildApprovalHarnessModel", () => {
  it("shows the MCP server and tool separately and keeps the full name in the tooltip", () => {
    const model = buildApprovalHarnessModel(approval("mcp:pet-hands:look"), t as never);
    expect(model.cat).toBe("mcp");
    expect(model.verb).toBe("pet-hands");
    expect(model.name).toBe("look");
    expect(model.metaTitle).toBe("mcp:pet-hands:look");
  });
});

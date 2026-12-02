// 待审批必须说「为什么」，但不能把内部 reason code 或 policy 英文原文抖进正文。
// 症状：Shell 行进待审批后空态只写「待确认」，用户看不出自己到底在确认什么。
import { describe, expect, it } from "vitest";

import { harnessApprovalBlurb } from "@laji/ui/harness-approval-blurb";

const t = (key: string) => `[${key}]`;

describe("harnessApprovalBlurb", () => {
  it("turns the shell allow-list reason into copy without the command", () => {
    const blurb = harnessApprovalBlurb(
      "shell command not in allow list: Get-ChildItem -Path 'C:\\Program Files' -Recurse",
      t,
    );
    expect(blurb).toBe("[stream.harnessApprovalNotInAllowList]");
  });

  it("turns the network reason into copy", () => {
    expect(harnessApprovalBlurb("sandbox:network", t)).toBe("[stream.harnessApprovalNetwork]");
  });

  it("keeps generic policy prose and internal codes out of the body", () => {
    expect(harnessApprovalBlurb("execute tool shell requires approval", t)).toBeUndefined();
    expect(harnessApprovalBlurb("policy:approval", t)).toBeUndefined();
    expect(harnessApprovalBlurb("sandbox:network", undefined)).toBeUndefined();
    expect(harnessApprovalBlurb("   ", t)).toBeUndefined();
  });

  it("drops the wire tool name from the mcp grant reason", () => {
    // 线名 `mcp:<server>:<tool>` 不进正文：工具名由摘要行 / 卡片头部给出。
    expect(harnessApprovalBlurb("mcp:pet-hands:look 是外部工具，按设置需要逐次授权", t)).toBe(
      "[stream.harnessApprovalMcpGrant]",
    );
    expect(harnessApprovalBlurb("mcp:pet-hands:look 是外部工具，按设置需要逐次授权", undefined)).toBeUndefined();
  });

  it("passes through reasons that are already human text", () => {
    expect(harnessApprovalBlurb("root 工具是外部工具，按设置需要逐次授权", t)).toBe(
      "root 工具是外部工具，按设置需要逐次授权",
    );
  });
});

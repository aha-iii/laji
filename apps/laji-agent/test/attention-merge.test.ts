// 症状：在时间线的待审批卡上点了「允许」，右下角待办坞里那张同一个 callId 的卡还挂着、
// 倒计时继续走。原因是坞的数据源是主进程随 init/snapshot 下发的 `crossAttention` 快照，
// 而时间线里的待审批卡是**工具项自带的 `tool.approval`**（`ToolHarnessPendingBlock` /
// `ShellHarnessBlock`），不是独立的 `approval` 项——过滤快照旧副本时只认 `approval` 项，
// 工具项那条裁决就永远对不上账。
import { describe, expect, it } from "vitest";

import type { ApprovalDecision, ApprovalInfo, ConversationState, ToolItem } from "@laji/client-core/shared/model";
import type { CrossSessionAttention } from "@laji/client-core/shared/messages";
import { mergeGlobalAttention } from "@laji/ui/attention-merge";

const CALL_ID = "call-look-1";
const RUN_ID = "run-1";

function approval(decision: ApprovalDecision): ApprovalInfo {
  return {
    callId: CALL_ID,
    toolName: "mcp:pet-hands:look",
    argumentsJson: "{}",
    reason: "mcp:pet-hands:look 是外部工具，按设置需要逐次授权",
    preview: "",
    source: "security:mcp_grant",
    decision,
  };
}

/** 时间线里的待审批卡：工具项 + 内嵌 approval。 */
function toolItem(decision: ApprovalDecision): ToolItem {
  return {
    kind: "tool",
    id: `tool:${CALL_ID}`,
    callId: CALL_ID,
    toolName: "mcp:pet-hands:look",
    argumentsJson: "{}",
    state: decision === "pending" ? "awaiting" : "running",
    output: "",
    outputBytes: 0,
    durationMs: 0,
    startedAtMs: 0,
    approval: approval(decision),
  };
}

function conversation(items: ToolItem[]): ConversationState {
  return { runs: [{ runId: RUN_ID, items }] } as unknown as ConversationState;
}

/** 主进程那份还没跟上裁决的快照。 */
const staleSnapshot: CrossSessionAttention[] = [
  {
    kind: "approval",
    runId: RUN_ID,
    sessionRootRunId: RUN_ID,
    sessionTitle: "看一下当前窗口",
    approval: approval("pending"),
  },
];

const merge = (items: ToolItem[]) =>
  mergeGlobalAttention({
    conversation: conversation(items),
    crossAttention: staleSnapshot,
    currentSessionRootId: RUN_ID,
  });

describe("mergeGlobalAttention", () => {
  it("drops the stale dock card once the timeline tool approval is decided", () => {
    // 修复前：`decided` 只认 kind==="approval"，工具项裁决对不上 → 坞里仍有一条。
    expect(merge([toolItem("allowed")])).toHaveLength(0);
    expect(merge([toolItem("denied")])).toHaveLength(0);
  });

  it("keeps the card while the tool approval is still pending", () => {
    const items = merge([toolItem("pending")]);
    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("approval");
  });

  it("still shows a pending item from another session", () => {
    const items = mergeGlobalAttention({
      conversation: conversation([]),
      crossAttention: [
        {
          kind: "approval",
          runId: "run-other",
          sessionRootRunId: "run-other",
          sessionTitle: "别的会话",
          approval: { ...approval("pending"), callId: "call-other" },
        },
      ],
      currentSessionRootId: RUN_ID,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.sessionTitle).toBe("别的会话");
  });

  // 计划不是审批：Plan 交付即终点，待确认的计划只有会话流里的 PlanCard 一个入口。
  // 坞里再挂一张（收起态胶囊还会显示成「待审批」）就是重复催办，用户会以为还有别的东西卡住。
  it("never docks a pending plan (own session or another)", () => {
    const plan = {
      kind: "plan" as const,
      id: `plan:${CALL_ID}`,
      callId: CALL_ID,
      planMarkdown: "## Plan\n\n# 黄山一日",
      planPath: ".laji/plans/20261112-黄山一日.plan.md",
      decision: "pending" as const,
      continuationRunId: null,
    };
    const ownSession = mergeGlobalAttention({
      conversation: { runs: [{ runId: RUN_ID, items: [plan] }] } as unknown as ConversationState,
      crossAttention: [],
      currentSessionRootId: RUN_ID,
    });
    expect(ownSession).toHaveLength(0);

    const otherSession = mergeGlobalAttention({
      conversation: conversation([]),
      crossAttention: [
        {
          kind: "plan",
          runId: "run-other",
          sessionRootRunId: "run-other",
          sessionTitle: "黄山计划",
          plan,
        },
      ],
      currentSessionRootId: RUN_ID,
    });
    expect(otherSession).toHaveLength(0);
  });
});

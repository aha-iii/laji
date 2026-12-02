import type { ConversationState } from "@laji/client-core/shared/model";
import type { CrossSessionAttention } from "@laji/client-core/shared/messages";
import {
  normalizeConversationState,
  pendingApprovals,
  pendingModeSwitches,
  pendingQuestions,
} from "@laji/client-core/shared/reducer";

import type { AttentionItem } from "./components/ApprovalDock";

/** 待办的记账键：类型 + runId + callId。快照与本地记录靠它对账。 */
function attentionKey(item: AttentionItem): string {
  switch (item.kind) {
    case "approval":
      return `approval:${item.runId}:${item.approval.callId}`;
    case "plan":
      return `plan:${item.runId}:${item.plan.callId}`;
    default:
      return `${item.kind}:${item.runId}:${item.item.callId}`;
  }
}

/**
 * 本地会话里**已经有裁决**的待办键。
 *
 * 时间线里的待审批卡有两种落点：`approval` 项（独立审批卡）和**工具项自带的
 * `tool.approval`**（`ToolHarnessPendingBlock` / `ShellHarnessBlock` 读的就是它）。
 * 两种都要算进来——只认前者的话，从时间线里允许掉的那条，快照副本永远剔不掉。
 */
export function decidedAttentionKeys(conversation: ConversationState): Set<string> {
  const out = new Set<string>();
  for (const run of normalizeConversationState(conversation).runs) {
    for (const item of run.items) {
      if (item.kind === "tool") {
        if (item.approval && item.approval.decision !== "pending") {
          out.add(`approval:${run.runId}:${item.approval.callId}`);
        }
      } else if (item.kind === "approval") {
        if (item.approval.decision !== "pending") out.add(`approval:${run.runId}:${item.approval.callId}`);
      } else if (item.kind === "plan") {
        if (item.decision !== "pending") out.add(`plan:${run.runId}:${item.callId}`);
      } else if (item.kind === "questions") {
        if (item.decision !== "pending") out.add(`questions:${run.runId}:${item.callId}`);
      } else if (item.kind === "modeSwitch") {
        if (item.decision !== "pending") out.add(`modeSwitch:${run.runId}:${item.callId}`);
      }
    }
  }
  return out;
}

/**
 * 待办坞的数据源：主进程汇总的**全部会话**待办 + 当前会话的本地待办，按类型 + runId + callId 去重。
 *
 * `crossAttention` 只在 init/snapshot 帧里下发，而焦点会话的裁决走的是增量 `approvalDecided`：
 * 本地已经变成 allowed，那份快照却还停在 pending，坞于是挂着一张早就点过的卡。同一条 callId
 * 只要本地已有非 pending 的记录，就不再采用快照里的旧副本。
 */
export function mergeGlobalAttention(args: {
  conversation: ConversationState;
  crossAttention: readonly CrossSessionAttention[];
  currentSessionRootId: string | null;
}): AttentionItem[] {
  const { conversation, crossAttention, currentSessionRootId } = args;
  const out: AttentionItem[] = [];
  const seen = new Set<string>();
  const push = (item: AttentionItem) => {
    const key = attentionKey(item);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  const decided = decidedAttentionKeys(conversation);
  for (const item of crossAttention) {
    // 计划卡同样不走坞：与会话流里的 PlanCard 重复（见下面本地段）。快照里的副本直接丢弃。
    if (item.kind === "plan") continue;
    if (decided.has(attentionKey(item as AttentionItem))) continue;
    push({
      ...item,
      // 当前会话的不必念叨来源；别的会话必须标出来，否则用户会以为是本会话的。
      sessionTitle: item.sessionRootRunId === currentSessionRootId ? null : item.sessionTitle,
    });
  }

  const here = { sessionRootRunId: currentSessionRootId ?? undefined, sessionTitle: null };
  for (const { runId, approval } of pendingApprovals(conversation)) {
    if (approval.decision === "pending") push({ kind: "approval", runId, approval, ...here });
  }
  // 不再给坞里送待确认计划：会话流里已有 PlanCard（含「确认计划」），坞里再弹一张是重复入口；
  // 跨会话的也一样能在它自己的会话流里确认。见 ApprovalDock 不再出现 kind === "plan"。
  for (const { runId, item } of pendingQuestions(conversation)) {
    if (item.decision === "pending") push({ kind: "questions", runId, item, ...here });
  }
  for (const { runId, item } of pendingModeSwitches(conversation)) {
    if (item.decision === "pending") push({ kind: "modeSwitch", runId, item, ...here });
  }
  return out;
}

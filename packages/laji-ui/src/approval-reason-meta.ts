import type { ApprovalRisk } from "@laji/client-core/shared/model";

import type { MessageKey } from "./i18n";

/** 告示条的附加信息：来源标签、「为什么」一行、是否走高危样式。 */
export interface ApprovalReasonMeta {
  /** 来源标签文案键；`undefined` = 不显示标签（来源未知）。 */
  labelKey?: MessageKey;
  /** 「为什么危险」文案键；`undefined` = 不显示这一行。 */
  whyKey?: MessageKey;
  /** 高危：红边 + 红图标 + 「高风险」前缀。 */
  severe: boolean;
}

const GATE_META: Record<string, { label: MessageKey; why: MessageKey }> = {
  "security:shell_scope": {
    label: "approval.src.outsideWorkspace",
    why: "approval.why.outsideWorkspace",
  },
  "security:egress": { label: "approval.src.egress", why: "approval.why.egress" },
  "security:supply_chain": { label: "approval.src.supplyChain", why: "approval.why.supplyChain" },
  "security:system_ops": { label: "approval.src.systemOps", why: "approval.why.systemOps" },
  "security:delete_budget": { label: "approval.src.deleteBudget", why: "approval.why.deleteBudget" },
  "security:mcp_grant": { label: "approval.src.mcpGrant", why: "approval.why.mcpGrant" },
};

/**
 * `policy:approval` 是同一来源下的四种不同事，只能从原因本身认出来。
 *
 * 后台按前缀屏蔽的默认档位（`write tool … requires approval`）不给标签也不给「为什么」：
 * 那句原因本身就不进正文，界面上只剩 diff 与按钮。
 */
function policyMeta(reason: string): { label: MessageKey; why: MessageKey } | undefined {
  if (/^sandbox:network$/i.test(reason)) {
    return { label: "approval.src.network", why: "approval.why.network" };
  }
  if (/not in allow list/i.test(reason)) {
    return { label: "approval.src.allowList", why: "approval.why.allowList" };
  }
  if (/^debug mode:/i.test(reason)) {
    return { label: "approval.src.debugWrite", why: "approval.why.debugWrite" };
  }
  return undefined;
}

/** `source` / 原始 reason / `risk` → 告示条要怎么长。 */
export function approvalReasonMeta(
  source: string | undefined,
  reason: string,
  risk: ApprovalRisk | undefined,
): ApprovalReasonMeta {
  const severe = risk === "high" || risk === "critical";
  // 闸门走表；`policy:approval` 的四种事只能从原因本身认；其余来源（preset 等）不标注。
  const hit =
    source === "policy:approval"
      ? policyMeta(reason)
      : source !== undefined && source !== ""
        ? GATE_META[source]
        : undefined;
  return { labelKey: hit?.label, whyKey: hit?.why, severe };
}

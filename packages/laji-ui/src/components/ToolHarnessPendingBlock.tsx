import { mcpToolParts, summarizeArgs } from "@laji/client-core/shared/args";
import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ToolItem } from "@laji/client-core/shared/model";

import type { StreamLineData } from "../activity-stream-group";
import { harnessApprovalBlurb } from "../harness-approval-blurb";
import { harnessApprovalMeta } from "../harness-approval-meta";
import { buildHarnessStreamModel } from "../harness-stream-kind";
import { useT } from "../i18n";
import { requestMcpTrust, useMcpTrustHandler } from "../mcp-trust-bus";
import { ApprovalTail } from "./ApprovalCountdown";
import { ApprovalReasonNotice } from "./ApprovalReasonNotice";
import { HarnessDetailActions, HarnessDetailLayer } from "./HarnessDetailActions";
import { HarnessStreamRow } from "./HarnessStreamRow";

interface Props {
  tool: ToolItem;
  runId: string;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
}

/** MCP / 其它非 Write·Shell 工具待审批 — 对齐 Harness 原型（摘要行 + chip）。 */
export function ToolHarnessPendingBlock({ tool, runId, onApprove }: Props) {
  const t = useT();
  const approval = tool.approval;
  const trustHandler = useMcpTrustHandler();
  /** 只有能在 `[permissions].allow` 里落规则的宿主才给这颗按钮。 */
  const trustServer = trustHandler ? mcpToolParts(approval?.toolName ?? "")?.server ?? "" : "";
  if (!approval || approval.decision !== "pending") return null;

  const plainLine: Extract<StreamLineData, { kind: "tool-plain" }> = {
    key: tool.id,
    kind: "tool-plain",
    label: "",
    faded: false,
    failed: false,
    tool,
  };
  const base = buildHarnessStreamModel(plainLine, t as (key: string) => string);
  if (!base) return null;

  const approvalMeta = harnessApprovalMeta(
    tool,
    { pending: true, failed: false, running: true },
    t,
  );
  const model = {
    ...base,
    ...approvalMeta,
    // 状态改在摘要行右端与角标同栏（`ApprovalTail`），行内不再重复一句「等待审批」。
    meta: undefined,
    live: true,
    executing: true,
  };

  const blurb = harnessApprovalBlurb(approval.reason, t);
  const argsSummary = summarizeArgs(tool.toolName, tool.argumentsJson).trim();
  const showArgs = argsSummary !== "" && argsSummary !== "{}";

  return (
    <div className="activity-stream-tool-pending" data-approval-call-id={approval.callId}>
      <HarnessStreamRow model={model} trailing={<ApprovalTail timeoutSecs={approval.timeoutSecs} />} />
      <HarnessDetailLayer pending>
        {blurb ? (
          <ApprovalReasonNotice
            text={blurb}
            rawReason={approval.reason}
            source={approval.source}
            risk={approval.risk}
            timeoutSecs={approval.timeoutSecs}
            decision={approval.decision}
          />
        ) : null}
        {showArgs ? <pre className="harness-detail-args">{argsSummary}</pre> : null}
        <HarnessDetailActions
          ariaLabel={t("approval.aria")}
          actions={[
            {
              key: "accept",
              label: t("approval.accept"),
              variant: "primary",
              onClick: () => onApprove(runId, approval.callId, "allow"),
            },
            {
              key: "reject",
              label: t("approval.reject"),
              variant: "danger",
              onClick: () => onApprove(runId, approval.callId, "deny"),
            },
            {
              key: "allowAll",
              label: t("approval.allowAll"),
              onClick: () => onApprove(runId, approval.callId, "allowAll"),
            },
            ...(trustServer !== ""
              ? [
                  {
                    key: "trust",
                    label: t("approval.trust", { server: trustServer }),
                    onClick: () => requestMcpTrust(trustServer, { runId, callId: approval.callId }),
                  },
                ]
              : []),
          ]}
        />
      </HarnessDetailLayer>
    </div>
  );
}

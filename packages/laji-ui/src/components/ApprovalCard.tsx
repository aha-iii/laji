import { useMemo, useState } from "react";

import { parseArgs, summarizeArgs, toolDisplayLabel, toolCategory } from "@laji/client-core/shared/args";
import { filterApplyPatchHunks, supportsHunkApproval } from "@laji/client-core/shared/diff";
import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { ApprovalReasonNotice } from "./ApprovalReasonNotice";
import { DiffView, patchHunksFromArgs } from "./DiffView";
import { Icon } from "./Icon";

interface Props {
  runId: string;
  approval: ApprovalInfo;
  onApprove(runId: string, callId: string, choice: ApprovalChoice, editedArgumentsJson?: string): void;
  onOpenDiff(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  /** Rendered inside a ToolCard: omit the tool header to avoid repeating it. */
  embedded?: boolean;
}

export function ApprovalCard({ runId, approval, onApprove, onOpenDiff, embedded }: Props) {
  const t = useT();
  const pending = approval.decision === "pending";
  const category = toolCategory(approval.toolName);
  const summary = summarizeArgs(approval.toolName, approval.argumentsJson);
  const hasPreview = approval.preview.trim() !== "";
  const content = !hasPreview && category !== "shell" ? contentArgument(approval.argumentsJson) : null;
  const patchHunks = useMemo(
    () => (supportsHunkApproval(approval.toolName) ? patchHunksFromArgs(approval.argumentsJson) : null),
    [approval.toolName, approval.argumentsJson],
  );
  const [rejectedHunks, setRejectedHunks] = useState<Set<number>>(() => new Set());

  const allowWithHunks = () => {
    if (!patchHunks?.length) {
      onApprove(runId, approval.callId, "allow");
      return;
    }
    const edited = filterApplyPatchHunks(approval.argumentsJson, rejectedHunks);
    if (!edited) {
      onApprove(runId, approval.callId, "deny");
      return;
    }
    onApprove(runId, approval.callId, "allow", edited);
  };

  return (
    <div
      className={`approval approval-${approval.decision}`}
      role="group"
      aria-label={t("approval.aria")}
      data-approval-call-id={approval.callId}
    >
      {!embedded && (
        <div className="approval-head">
          <Icon name="warning" />
          <span className="approval-title">
            <b title={approval.toolName}>{toolDisplayLabel(approval.toolName, t)}</b> {t("approval.requests")}
          </span>
        </div>
      )}
      {category === "shell" && (
        <pre className="shell-cmd">
          <span className="prompt-sign">$</span> {summary}
        </pre>
      )}
      {approval.reason && (
        <ApprovalReasonNotice
          text={approval.reason}
          rawReason={approval.reason}
          source={approval.source}
          risk={approval.risk}
          timeoutSecs={approval.timeoutSecs}
          decision={approval.decision}
        />
      )}
      {hasPreview && (
        <DiffView
          text={approval.preview}
          patchHunks={patchHunks}
          rejectedHunks={rejectedHunks}
          onToggleHunk={
            pending && patchHunks
              ? (index, accepted) => {
                  setRejectedHunks((prev) => {
                    const next = new Set(prev);
                    if (accepted) next.delete(index);
                    else next.add(index);
                    return next;
                  });
                }
              : undefined
          }
        />
      )}
      {content !== null && (
        <details className="approval-content">
          <summary>{t("approval.content", { n: content.split("\n").length })}</summary>
          <pre>{content}</pre>
        </details>
      )}
      <div className="approval-actions">
        {pending ? (
          <>
            <button className="btn btn-primary" onClick={allowWithHunks}>
              <Icon name="check" size={12} /> {t("approval.allow")}
            </button>
            <button className="btn btn-danger" onClick={() => onApprove(runId, approval.callId, "deny")}>
              <Icon name="x" size={12} /> {t("approval.deny")}
            </button>
            <button className="btn btn-secondary" title={t("approval.allowAll.title")} onClick={() => onApprove(runId, approval.callId, "allowAll")}>
              {t("approval.allowAll")}
            </button>
          </>
        ) : (
          <span className={`decision decision-${approval.decision}`}>
            <Icon name={approval.decision === "allowed" ? "check" : "x"} size={12} />
            {t(approval.decision === "allowed" ? "approval.allowed" : "approval.denied")}
          </span>
        )}
        <span className="spacer" />
        {(hasPreview || category === "write") && (
          <button
            className="link-btn"
            title={t("approval.openDiff.title")}
            onClick={() => onOpenDiff(approval.toolName, approval.argumentsJson, approval.preview, approval.callId)}
          >
            <Icon name="diff" size={12} /> {t("approval.openDiff")}
          </button>
        )}
      </div>
    </div>
  );
}

function contentArgument(argumentsJson: string): string | null {
  const v = parseArgs(argumentsJson);
  const c = v?.["content"];
  return typeof c === "string" ? c : null;
}

import { useMemo } from "react";

import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo } from "@laji/client-core/shared/model";

import { resolveWritePreview, splitDiffHunks } from "../file-change-preview";
import { suppressDetailsToggleOnHarnessControl } from "../harness-details-summary";
import { harnessApprovalMeta } from "../harness-approval-meta";
import { harnessPolicyDenyMeta } from "../harness-policy-deny-meta";
import { harnessRunTerminatedToolMeta } from "../harness-run-terminated-meta";
import { buildHarnessStreamModel } from "../harness-stream-kind";
import type { StreamLineData } from "../activity-stream-group";
import { useT } from "../i18n";
import { FileChangeCard } from "./FileChangeCard";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";
import { WritePendingPaper } from "./WritePendingPaper";

interface Props {
  line: Extract<StreamLineData, { kind: "tool-write" }>;
  runId: string;
  failed?: boolean;
  pendingApproval: boolean;
  onOpenFile(path: string): void;
  onOpenDiff?(toolName: string, argumentsJson: string, preview: string, callId: string): void;
  onApprove?(runId: string, callId: string, choice: ApprovalChoice): void;
  approval?: ApprovalInfo;
}

/** Write tool-write: single details block; harness summary + diff body (no DiffCardHead). */
export function WriteHarnessBlock({
  line,
  runId,
  failed,
  pendingApproval,
  onOpenFile,
  onOpenDiff,
  onApprove,
  approval,
}: Props) {
  const t = useT();
  const preview = resolveWritePreview(
    line.tool.toolName,
    line.tool.argumentsJson,
    line.tool.approval?.preview,
    line.tool.output,
    line.tool.writePreview,
  );
  const hunks = useMemo(() => (preview !== "" ? splitDiffHunks(preview) : []), [preview]);
  const totals = hunks.reduce(
    (acc, h) => ({ added: acc.added + h.added, removed: acc.removed + h.removed }),
    { added: 0, removed: 0 },
  );

  const harnessBase = buildHarnessStreamModel(line, t as (key: string) => string);
  const approvalMeta = harnessApprovalMeta(
    line.tool,
    { pending: pendingApproval, failed: Boolean(failed), running: line.running },
    t,
  );
  const policyDenyMeta = harnessPolicyDenyMeta(line.tool, { failed: Boolean(failed) }, t);
  const runTerminatedMeta = harnessRunTerminatedToolMeta(line.tool, { failed: Boolean(failed) }, t);
  const harness = harnessBase
    ? {
        ...harnessBase,
        meta:
          approvalMeta.meta ?? policyDenyMeta.meta ?? runTerminatedMeta.meta ?? harnessBase.meta,
        metaTone:
          approvalMeta.metaTone ??
          policyDenyMeta.metaTone ??
          runTerminatedMeta.metaTone ??
          harnessBase.metaTone,
        metaTitle: approvalMeta.meta
          ? undefined
          : policyDenyMeta.metaTitle ?? runTerminatedMeta.metaTitle,
        metaReasonClickable:
          policyDenyMeta.metaReasonClickable ?? runTerminatedMeta.metaReasonClickable,
        statAdded: hunks.length > 0 && totals.added > 0 ? totals.added : undefined,
        statRemoved: hunks.length > 0 && totals.removed > 0 ? totals.removed : undefined,
      }
    : null;

  // Default collapsed; expand while a write is still running (show the diff as it lands) and when
  // approval is required. Done blocks fold back to the summary row.
  const forceOpen = pendingApproval || Boolean(line.running);

  const openPath = (p: string) => {
    if (onOpenDiff && preview.trim() !== "") {
      onOpenDiff(line.tool.toolName, line.tool.argumentsJson, preview, line.tool.callId);
      return;
    }
    onOpenFile(p);
  };

  return (
    <details className={`write-harness-block${line.running ? " is-live" : ""}`} open={forceOpen || undefined}>
      <summary
        className="write-harness-summary"
        onClickCapture={suppressDetailsToggleOnHarnessControl}
      >
        {harness ? (
          <HarnessStreamRow
            model={harness}
            failed={failed}
            onOpenPath={openPath}
            className="write-harness-summary-row"
          />
        ) : null}
        <Icon name="chevron" size={12} className="chev stream-row-lead write-harness-chev" aria-hidden />
      </summary>
      <div className={`write-harness-body${pendingApproval ? " write-harness-body--pending" : ""}`}>
        {line.running && hunks.length === 0 ? <WritePendingPaper /> : null}
        <FileChangeCard
          presentation="harness"
          path={line.path}
          toolName={line.tool.toolName}
          argumentsJson={line.tool.argumentsJson}
          approvalPreview={line.tool.approval?.preview}
          output={line.tool.output}
          writePreview={line.tool.writePreview}
          failed={failed}
          running={line.running}
          pendingApproval={pendingApproval}
          runId={runId}
          approval={approval}
          onApprove={pendingApproval ? onApprove : undefined}
          callId={line.tool.callId}
          onOpenFile={openPath}
        />
      </div>
    </details>
  );
}

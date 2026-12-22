import { useLiveElapsed } from "../use-live-elapsed";
import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo, ToolItem } from "@laji/client-core/shared/model";
import { parseRunTerminatedBeforeToolFinished } from "@laji/client-core/shared/tool-failure";

import { suppressDetailsToggleOnHarnessControl } from "../harness-details-summary";
import { harnessApprovalBlurb } from "../harness-approval-blurb";
import { harnessApprovalMeta } from "../harness-approval-meta";
import { harnessPolicyDenyMeta } from "../harness-policy-deny-meta";
import { harnessRunTerminatedToolMeta } from "../harness-run-terminated-meta";
import { buildHarnessStreamModel, buildShellHarnessHeadModel } from "../harness-stream-kind";
import type { StreamLineData } from "../activity-stream-group";
import { formatDuration } from "../format";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import {
  isShellIdlePromptTimeoutOutput,
  isShellWallTimeoutOutput,
} from "../shell-boundary";
import { shellCommand, shellDescription } from "../stream-tool-labels";
import { ApprovalTail } from "./ApprovalCountdown";
import { ApprovalReasonNotice } from "./ApprovalReasonNotice";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";
import { ShellRunHarnessBody } from "./ShellRunCard";

type ShellLine = Extract<StreamLineData, { kind: "tool-wait" | "tool-cmd" }>;

interface Props {
  tool: ToolItem;
  running: boolean;
  failed: boolean;
  elapsedMs?: number;
  timeoutMs?: number;
  defaultExpanded?: boolean;
  detail?: string;
  pendingApproval?: {
    runId: string;
    approval: ApprovalInfo;
    onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
  };
  onStop?(): void;
  onRunInBackground?(): void;
  /** When set, builds harness head from stream line (tool-wait / tool-cmd). */
  line?: ShellLine;
}

function ShellElapsed({ startedAt, initial, timeoutMs }: {
  startedAt: number;
  initial: number;
  timeoutMs?: number;
}) {
  const elapsed = useLiveElapsed(startedAt, initial);
  const budget = timeoutMs !== undefined && timeoutMs > 0;
  if (!budget && !elapsed) return null;
  return (
    <span className="harness-stream-meta">
      {formatDuration(elapsed)}{budget ? " / " + formatDuration(timeoutMs) : ""}
    </span>
  );
}

function shellHarnessMeta(
  t: (key: MessageKey) => string,
  opts: {
    failed: boolean;
    pending: boolean;
    elapsedMs?: number;
    durationMs?: number;
    output: string;
  },
): string | undefined {
  if (opts.pending) return t("status.awaiting");
  const elapsed = opts.durationMs ?? opts.elapsedMs;
  if (opts.failed) {
    const runTerm = parseRunTerminatedBeforeToolFinished(opts.output);
    if (runTerm === "cancelled") return t("stream.harnessToolCancelled");
    if (runTerm === "failed") return t("stream.harnessToolRunIncomplete");
    const timedOut =
      isShellWallTimeoutOutput(opts.output) || isShellIdlePromptTimeoutOutput(opts.output);
    const label = timedOut
      ? isShellIdlePromptTimeoutOutput(opts.output)
        ? t("stream.shellIdlePromptTimeout")
        : t("stream.shellWallTimeout")
      : t("stream.commandFailed");
    return elapsed !== undefined && elapsed > 0 ? `${label} · ${formatDuration(elapsed)}` : label;
  }
  if (elapsed !== undefined && elapsed > 0) return formatDuration(elapsed);
  return undefined;
}

/** Shell tool: single details block; harness summary + terminal detail (no ShellRunCard second head). */
export function ShellHarnessBlock({
  tool,
  running,
  failed,
  elapsedMs,
  timeoutMs,
  defaultExpanded = false,
  detail = "",
  pendingApproval,
  onStop,
  onRunInBackground,
  line,
}: Props) {
  const t = useT();
  const command = shellCommand(tool) || detail;
  const pending = pendingApproval?.approval.decision === "pending" || tool.approval?.decision === "pending";
  // 原因条由本层渲染（原型顺序：摘要行 → 告警卡 → `$ command`），因此**决策态也带结果徽标**；
  // 下面的 meta 在「有卡」时让位，同一结果不会在行内外各写一遍。
  const approval = tool.approval;
  const approvalReason = approval?.reason ?? "";
  const approvalBlurb = approvalReason === "" ? "" : (harnessApprovalBlurb(approvalReason, t) ?? "");
  const durationMs = !running ? tool.durationMs : undefined;
  const approvalMeta = harnessApprovalMeta(tool, { pending, failed, running }, t);
  const policyDenyMeta = harnessPolicyDenyMeta(tool, { failed }, t);
  const runTerminatedMeta = harnessRunTerminatedToolMeta(tool, { failed }, t);
  // 待审批时「等待审批」不在行内 —— 它跟剩余时间同栏在右端（`ApprovalTail`）。
  const meta = pending || approvalBlurb !== ""
    ? undefined
    : (approvalMeta.meta ??
      policyDenyMeta.meta ??
      runTerminatedMeta.meta ??
      (running ? undefined : shellHarnessMeta(t, {
        failed,
        pending,
        elapsedMs,
        durationMs,
        output: tool.output,
      })));

  const harnessFromLine = line ? buildHarnessStreamModel(line, t as (key: string) => string) : null;
  const harness =
    harnessFromLine != null
      ? {
          ...harnessFromLine,
          meta: pending ? undefined : meta ?? harnessFromLine.meta,
          metaTone:
            approvalMeta.metaTone ??
            policyDenyMeta.metaTone ??
            runTerminatedMeta.metaTone ??
            harnessFromLine.metaTone,
          metaTitle: approvalMeta.meta
            ? undefined
            : policyDenyMeta.metaTitle ?? runTerminatedMeta.metaTitle,
          metaReasonClickable:
            policyDenyMeta.metaReasonClickable ?? runTerminatedMeta.metaReasonClickable,
          live: running,
        }
      : buildShellHarnessHeadModel(command, {
          live: running,
          meta,
          metaTone: approvalMeta.metaTone ?? policyDenyMeta.metaTone ?? runTerminatedMeta.metaTone,
          description: shellDescription(tool),
        });

  const defaultOpen = running || pending || defaultExpanded;

  return (
    <details
      className={`shell-harness-block${running ? " is-live" : ""}${!running && !failed ? " is-done" : ""}${failed ? " is-failed" : ""}`}
      open={defaultOpen || undefined}
      data-approval-call-id={pending ? approval?.callId : undefined}
    >
      <summary
        className="shell-harness-summary"
        onClickCapture={suppressDetailsToggleOnHarnessControl}
      >
        <HarnessStreamRow
          model={harness}
          failed={failed}
          className="shell-harness-summary-row"
          shimmerName={running}
          trailing={
            pending ? <ApprovalTail timeoutSecs={tool.approval?.timeoutSecs} /> :
            running && !harness.meta && !approvalBlurb && elapsedMs !== undefined ? (
              <ShellElapsed startedAt={tool.startedAtMs} initial={elapsedMs} timeoutMs={timeoutMs} />
            ) : undefined
          }
        />
        <Icon name="chevron" size={14} className="chev stream-row-lead write-harness-chev" aria-hidden />
      </summary>
      {approvalBlurb === "" ? null : (
        <div className="shell-harness-approval">
          <ApprovalReasonNotice
            text={approvalBlurb}
            rawReason={approvalReason}
            source={approval?.source}
            risk={approval?.risk}
            timeoutSecs={pending ? approval?.timeoutSecs : undefined}
            decision={approval?.decision ?? "pending"}
          />
        </div>
      )}
      <ShellRunHarnessBody
        command={command}
        detail={detail}
        output={tool.output}
        running={running}
        failed={failed}
        elapsedMs={elapsedMs ?? durationMs}
        pendingApproval={pendingApproval}
        onStop={onStop}
        onRunInBackground={onRunInBackground}
      />
    </details>
  );
}

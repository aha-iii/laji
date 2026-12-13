import { useEffect, useState } from "react";

import type { PlanChoice } from "@laji/client-core/shared/messages";
import type { PlanItem } from "@laji/client-core/shared/model";
import {
  parsePlanBlurb,
  parsePlanHarnessBlurb,
  parsePlanTitle,
} from "../run-activity";
import { thoughtTailOneLine } from "../thought-tail-preview";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { Icon } from "./Icon";
import type { HarnessStreamModel } from "../harness-stream-kind";
import { HarnessDetailActions, HarnessDetailLayer } from "./HarnessDetailActions";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { PlanStepList } from "./PlanStepList";

export interface OpenPlanPayload {
  runId: string;
  callId: string;
  title: string;
  markdown: string;
  /** 归档路径（`.laji/plans/<日期>-<slug>.plan.md`）；缺省 = 还没落盘，退回按标题拼虚拟路径。 */
  path?: string;
  editing?: boolean;
}

interface Props {
  runId: string;
  item: PlanItem;
  /** Sticky above composer; hides duplicate in timeline when set. */
  dock?: boolean;
  /** Activity stream / Composer dock: harness head + detail layer (no legacy card chrome). */
  presentation?: "card" | "harness";
  /** Agent→Plan path: Build executes todos; native Plan: confirm only. */
  executeAfterApprove?: boolean;
  onDecide(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onOpenPlan?: (payload: OpenPlanPayload) => void;
}

const DECISION_KEY: Record<Exclude<PlanItem["decision"], "pending">, MessageKey> = {
  approved: "plan.approved",
  edited: "plan.edited",
  rejected: "plan.rejected",
};

export function PlanCard({
  runId,
  item,
  dock = false,
  presentation = "card",
  executeAfterApprove = false,
  onDecide,
  onOpenPlan,
}: Props) {
  const t = useT();
  const useHarness = presentation === "harness" || dock;
  const pending = item.decision === "pending";
  const planTitle = parsePlanTitle(item.planMarkdown) ?? t("plan.title");
  const planBlurb = parsePlanBlurb(item.planMarkdown);
  const planHarnessBlurb = parsePlanHarnessBlurb(item.planMarkdown, dock ? 2400 : 160);
  const canOpen = Boolean(onOpenPlan);
  const [planOpen, setPlanOpen] = useState<boolean | null>(null);

  const openPlan = (editing = false) => {
    onOpenPlan?.({
      runId,
      callId: item.callId,
      title: planTitle,
      markdown: item.planMarkdown,
      path: item.planPath,
      editing,
    });
  };

  const planReadyForConfirm =
    planBlurb.trim().length > 0 || parsePlanTitle(item.planMarkdown) != null || item.planMarkdown.trim().length > 8;
  const statusLabel = pending
    ? planReadyForConfirm
      ? t("plan.status.awaitingConfirm")
      : t("plan.status.creating")
    : t(DECISION_KEY[item.decision as Exclude<PlanItem["decision"], "pending">]);

  useEffect(() => {
    // 待确认：就绪即展开；决策落地（pending → 已接受/已编辑/已拒绝）时也展开一次，
    // 让“刚处理完的那张卡”能看到结果。展开后用户手动收起不再被抢回来（依赖未变）。
    if (planReadyForConfirm) setPlanOpen(true);
  }, [planReadyForConfirm, item.callId, item.decision]);

  if (useHarness) {
    /** Head row: Plan · status only (plan title lives in detail / message body). */
    const creating = pending && !planReadyForConfirm;
    const tailPreview =
      creating && planHarnessBlurb ? thoughtTailOneLine(planHarnessBlurb) : "";
    const headModel: HarnessStreamModel = {
      cat: "plan",
      tagLabel: "Plan",
      name: statusLabel,
      summaryPreview: creating && tailPreview ? tailPreview : undefined,
      live: creating,
    };
    const canOpenPlan = canOpen && item.decision !== "rejected";

    if (!pending) {
      const detail = (
        <HarnessDetailLayer>
          {planBlurb ? <p className="harness-detail-blurb">{planBlurb}</p> : null}
          {canOpenPlan ? (
            <HarnessDetailActions
              actions={[
                {
                  key: "open",
                  label: t("plan.open"),
                  variant: "primary",
                  onClick: () => openPlan(false),
                },
                ...(item.decision === "edited"
                  ? [
                      {
                        key: "edit",
                        label: t("plan.edit"),
                        onClick: () => openPlan(false),
                      },
                    ]
                  : []),
              ]}
            />
          ) : null}
        </HarnessDetailLayer>
      );

      if (!dock) {
        return (
          <details
            className="interaction-harness-unit plan-harness-block plan-harness-block--settled plan-harness-block--collapsible activity-stream-reasoning"
            role="group"
            aria-label={t("plan.aria")}
            open={planOpen ?? true}
            onToggle={(e) => setPlanOpen(e.currentTarget.open)}
          >
            <summary className="plan-harness-summary">
              <HarnessStreamRow model={headModel} shimmerName={false} className="plan-harness-summary-row" />
              <Icon name="chevron" size={12} className="chev stream-row-lead" />
            </summary>
            {detail}
          </details>
        );
      }

      return (
        <div
          className="interaction-harness-unit plan-harness-block plan-harness-block--settled"
          role="group"
          aria-label={t("plan.aria")}
        >
          <div className="plan-harness-head-row">
            <HarnessStreamRow model={headModel} shimmerName={false} />
          </div>
          {detail}
        </div>
      );
    }

    const detailsOpen = planOpen ?? false;

    return (
      <details
        className={[
          "interaction-harness-unit",
          "plan-harness-block",
          "plan-harness-block--pending",
          "plan-harness-block--collapsible",
          "activity-stream-reasoning",
          "activity-stream-reasoning--tail-preview",
          creating ? "live" : "",
          creating && !tailPreview ? "think-preview-empty" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        open={detailsOpen}
        onToggle={(e) => setPlanOpen(e.currentTarget.open)}
        role="group"
        aria-label={t("plan.aria")}
      >
        <summary className="plan-harness-summary">
          <HarnessStreamRow
            model={headModel}
            shimmerName={false}
            className="plan-harness-summary-row"
          />
          <Icon name="chevron" size={12} className="chev stream-row-lead" />
        </summary>
        <HarnessDetailLayer pending={planReadyForConfirm}>
          {planHarnessBlurb ? (
            <p className="harness-detail-blurb harness-detail-blurb--plan-stream">{planHarnessBlurb}</p>
          ) : null}
          {planReadyForConfirm && item.planMarkdown ? (
            <div className="plan-harness-todos">
              <PlanStepList markdown={item.planMarkdown} pending preview />
            </div>
          ) : null}
          {planReadyForConfirm ? (
            <HarnessDetailActions
              actions={[
                {
                  key: "accept",
                  label: t("plan.accept"),
                  variant: "primary",
                  onClick: () => onDecide(runId, item.callId, "approve", ""),
                },
                {
                  key: "reject",
                  label: t("plan.reject"),
                  variant: "danger",
                  onClick: () => onDecide(runId, item.callId, "reject", ""),
                },
                ...(canOpen
                  ? [
                      {
                        key: "open",
                        label: t("plan.open"),
                        variant: "primary" as const,
                        onClick: () => openPlan(false),
                      },
                    ]
                  : []),
              ]}
            />
          ) : null}
        </HarnessDetailLayer>
      </details>
    );
  }

  return (
    <div
      className={`plan-card plan-card-${item.decision}${dock ? " plan-card-dock" : ""}`}
      role="group"
      aria-label={t("plan.aria")}
    >
      <div className="plan-card-head">
        <h3 className="plan-card-title" title={planTitle}>
          {planTitle}
        </h3>
        <span
          className={`plan-card-status plan-card-status-${pending ? "pending" : item.decision}`}
          aria-live="polite"
        >
          {!pending && item.decision !== "rejected" ? <Icon name="check" size={12} /> : null}
          {!pending && item.decision === "rejected" ? <Icon name="x" size={12} /> : null}
          {statusLabel}
        </span>
      </div>

      {planBlurb ? (
        <div className="plan-card-body">
          <p className="plan-card-blurb">{planBlurb}</p>
        </div>
      ) : null}

      {pending ? (
        <div className="plan-card-foot">
          <div className="plan-card-actions">
            {canOpen ? (
              <button type="button" className="btn btn-link plan-card-open" onClick={() => openPlan(false)}>
                {t("plan.open")}
              </button>
            ) : null}
            <span className="plan-card-actions-spacer" />
            <button type="button" className="btn btn-link plan-card-reject" onClick={() => onDecide(runId, item.callId, "reject", "")}>
              {t("plan.reject")}
            </button>
            <button type="button" className="btn btn-build" onClick={() => onDecide(runId, item.callId, "approve", "")}>
              {executeAfterApprove ? t("plan.build") : t("plan.confirm")}{" "}
              <Icon name="enter" size={12} />
            </button>
          </div>
        </div>
      ) : canOpen && item.decision !== "rejected" ? (
        <div className="plan-card-foot plan-card-foot-approved">
          <button type="button" className="btn btn-link plan-card-open" onClick={() => openPlan(false)}>
            {t("plan.open")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

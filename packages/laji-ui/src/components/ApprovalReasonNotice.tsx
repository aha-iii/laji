import type { ApprovalDecision, ApprovalRisk } from "@laji/client-core/shared/model";

import { approvalReasonMeta } from "../approval-reason-meta";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { Icon } from "./Icon";

interface Props {
  /** 已本地化的原因正文（`harnessApprovalBlurb` 的结果或引擎原句）；省 = 只留来源与「为什么」行。 */
  text?: string;
  /** daemon 原始 reason；`policy:approval` 下要靠它区分联网 / 允许列表 / Debug 档。 */
  rawReason?: string;
  /** 命中来源，如 `security:egress`；空 = 未知（旧 daemon 或策略层未给）。 */
  source?: string;
  risk?: ApprovalRisk;
  /**
   * 距审批截止的剩余秒数（进审批那一刻的快照）。只有 ≤ 1 分钟才在卡里补一句「即将自动拒绝」——
   * 秒级走动的剩余时间是摘要行右端那枚角标（`ApprovalCountdown`）的事，不在这里重复。
   */
  timeoutSecs?: number;
  /**
   * 决策态。`pending`（默认）时卡里不显示状态 —— 待审批状态在外壳摘要行右端；
   * `allowed` / `denied` 时结果落在卡右上角，跟着原因一起留档。
   */
  decision?: ApprovalDecision;
}

/** 决策态在卡右上角显示哪句。 */
function decisionLabelKey(decision: ApprovalDecision): MessageKey | undefined {
  if (decision === "allowed") return "approval.allowed";
  if (decision === "denied") return "approval.denied";
  return undefined;
}

/**
 * 待审批「原因」告示条：淡 warn 底 + 左实色条 + 图标，宽度随文案自适应。
 *
 * 第一行永远与左侧图标、右侧状态徽标同行：原因放不下时在末尾省略号（完整原文挂 `title`）；
 * 下面「为什么」那行不够放就折行、不截断。
 */
export function ApprovalReasonNotice({
  text,
  rawReason,
  source,
  risk,
  timeoutSecs,
  decision = "pending",
}: Props) {
  const t = useT();
  const meta = approvalReasonMeta(source, rawReason ?? text ?? "", risk);
  const statusKey = decisionLabelKey(decision);
  const imminent =
    decision === "pending" && timeoutSecs !== undefined && timeoutSecs > 0 && timeoutSecs <= 60;

  return (
    <div
      className={`approval-reason-notice${meta.severe ? " approval-reason-notice--high" : ""}${
        statusKey ? " approval-reason-notice--decided" : ""
      }`}
      role="status"
    >
      <Icon name="warning" size={13} />
      <div className="approval-reason-body">
        <span className="approval-reason-line">
          {meta.labelKey ? <span className="approval-reason-src">{t(meta.labelKey)}</span> : null}
          {text ? (
            <span className="approval-reason-text" title={text}>
              {meta.severe ? `${t("approval.risk.high")} · ${text}` : text}
            </span>
          ) : null}
        </span>
        {meta.whyKey ? <span className="approval-reason-why">{t(meta.whyKey)}</span> : null}
        {imminent ? <span className="approval-reason-imminent">{t("approval.timeoutImminent")}</span> : null}
      </div>
      {statusKey ? (
        <span className={`approval-reason-status approval-reason-status--${decision}`}>
          {t(statusKey)}
        </span>
      ) : null}
    </div>
  );
}

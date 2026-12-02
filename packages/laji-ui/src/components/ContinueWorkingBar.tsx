// Unified resume affordance: budget pause or event-stream interruption.

import type { RunContinueReason } from "@laji/client-core/shared/run-continue";
import type { RunItem } from "@laji/client-core/shared/model";
import { useI18n } from "../i18n";

export interface ContinueWorkingBarProps {
  reason: RunContinueReason;
  budget?: Pick<Extract<RunItem, { kind: "budgetLimit" }>, "used" | "max" | "limitKind">;
  onContinue(): void;
}

export function ContinueWorkingBar({ reason, budget, onContinue }: ContinueWorkingBarProps) {
  const { t } = useI18n();
  let title: string;
  let subtitle: string | null = null;
  if (reason === "budget" && budget) {
    const n = budget.max > 0 ? budget.max : budget.used;
    title =
      budget.limitKind === "wall"
        ? t("budgetLimit.titleWall", { n: String(n) })
        : budget.limitKind === "turn"
          ? t("budgetLimit.titleTurns", { n: String(n) })
          : t("budgetLimit.titleTools", { n: String(n) });
    subtitle = t("continueWorking.subtitle.budget");
  } else if (reason === "user_stopped") {
    title = t("continueWorking.title.userStopped");
    subtitle = t("continueWorking.subtitle.userStopped");
  } else {
    title = t("continueWorking.title.stream");
    subtitle = t("continueWorking.subtitle.stream");
  }

  return (
    <div className="budget-resume-bar continue-working-bar" role="status">
      <div className="budget-resume-copy">
        <div className="budget-resume-title">{title}</div>
        {subtitle ? <div className="budget-resume-sub">{subtitle}</div> : null}
      </div>
      <button type="button" className="budget-resume-btn" onClick={onContinue}>
        {t("continueWorking.action")}
        <span className="budget-resume-kbd" aria-hidden="true">
          ↵
        </span>
      </button>
    </div>
  );
}

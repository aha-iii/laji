// Cursor-style pause bar when tool/turn budget is exhausted.

import { useI18n } from "../i18n";

export interface BudgetResumeBarProps {
  used: number;
  max: number;
  limitKind: "tool" | "turn" | "wall";
  onResume(): void;
}

export function BudgetResumeBar({ used, max, limitKind, onResume }: BudgetResumeBarProps) {
  const { t } = useI18n();
  const n = max > 0 ? max : used;
  const title =
    limitKind === "wall"
      ? t("budgetLimit.titleWall", { n: String(n) })
      : limitKind === "turn"
        ? t("budgetLimit.titleTurns", { n: String(n) })
        : t("budgetLimit.titleTools", { n: String(n) });

  return (
    <div className="budget-resume-bar" role="status">
      <div className="budget-resume-copy">
        <div className="budget-resume-title">{title}</div>
      </div>
      <button type="button" className="budget-resume-btn" onClick={onResume}>
        {t("budgetLimit.resume")}
        <span className="budget-resume-kbd" aria-hidden="true">
          ↵
        </span>
      </button>
    </div>
  );
}

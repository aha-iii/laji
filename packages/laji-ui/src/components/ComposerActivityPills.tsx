import { useT } from "../i18n";

interface Props {
  reviewCount: number;
  /** Shown when Task Hub is hidden (single live run, no queue). */
  workingCount?: number;
}

export function ComposerActivityPills({ reviewCount, workingCount = 0 }: Props) {
  const t = useT();

  if (reviewCount === 0 && workingCount === 0) return null;

  return (
    <div className="composer-activity-pills" aria-label={t("composer.activity.aria")}>
      {reviewCount > 0 ? (
        <span className="composer-activity-pill review">
          {t(reviewCount === 1 ? "composer.activity.review.one" : "composer.activity.review.other", { n: reviewCount })}
        </span>
      ) : null}
      {workingCount > 0 ? (
        <span className="composer-activity-pill working">
          {t(workingCount === 1 ? "composer.activity.working.one" : "composer.activity.working.other", { n: workingCount })}
        </span>
      ) : null}
    </div>
  );
}

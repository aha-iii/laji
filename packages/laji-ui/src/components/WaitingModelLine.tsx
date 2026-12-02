import { useI18n, type MessageKey } from "../i18n";
import { liveShimmerClass } from "../live-shimmer";

/** Between-tool model wait (Auto / Agent) — shimmer label only, no Plan harness row. */
export function WaitingModelLine({ labelKey, live = true }: { labelKey: MessageKey; live?: boolean }) {
  const { t } = useI18n();
  const shimmer = live ? liveShimmerClass(true) : "";
  return (
    <div className="activity-stream-waiting-model" role="status" aria-busy={live || undefined}>
      <span className={`activity-stream-waiting-model-label ${shimmer}`.trim()}>{t(labelKey)}</span>
    </div>
  );
}

import { useI18n, type MessageKey } from "../i18n";
import { buildPlanPhaseHarnessModel } from "../harness-stream-kind";
import { HarnessStreamRow } from "./HarnessStreamRow";

/** Plan-mode transition row (clarifying / drafting plan / creating todos). */
export function PlanPhaseLine({ labelKey, live = false }: { labelKey: MessageKey; live?: boolean }) {
  const { t } = useI18n();
  const model = buildPlanPhaseHarnessModel(t(labelKey), live);
  return (
    <div className="activity-stream-plan-phase" role="status" aria-busy={live || undefined}>
      <HarnessStreamRow model={model} shimmerName={false} />
    </div>
  );
}

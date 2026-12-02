import { useI18n, type MessageKey } from "../i18n";
import { planningLiveCopyKeys } from "../run-activity";
import { buildNextStepHarnessModel } from "../harness-stream-kind";
import { HarnessStreamRow } from "./HarnessStreamRow";

/** Auto 工具空档尾行：Next · 规划下一步…（与 Plan 阶段行分离）。 */
export function NextStepLine({ labelKey, live = true }: { labelKey: MessageKey; live?: boolean }) {
  const { t } = useI18n();
  const copy = planningLiveCopyKeys(labelKey);
  const model = buildNextStepHarnessModel({
    name: t(copy.nameKey as MessageKey),
    meta: copy.metaKey ? t(copy.metaKey as MessageKey) : undefined,
    live,
  });
  return (
    <div className="activity-stream-next-tail" role="status" aria-busy={live || undefined}>
      <HarnessStreamRow model={model} shimmerName={false} />
    </div>
  );
}

import type { RunView } from "@laji/client-core/shared/model";

import { useI18n } from "../i18n";
import { WaitingModelLine } from "./WaitingModelLine";

/** Run 首 token / reasoning 之前：统一展示「正在理解你的问题…」（与 ActivityStreamFeed 互斥）。 */
export function RunPreflightCard(_props: { run?: RunView }) {
  const { t } = useI18n();

  return (
    <div className="activity-stream" role="status" aria-live="polite" aria-busy="true">
      <WaitingModelLine labelKey="run.preflight.understanding.title" live />
    </div>
  );
}

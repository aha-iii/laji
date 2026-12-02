// Bottom panel: diagnostics list (placeholder until language service integration).

import { useWorkbenchHost } from "../host";

export function ProblemsPanel() {
  const { t } = useWorkbenchHost();
  return (
    <div className="ed-panel-placeholder">
      <p className="muted">{t("panel.problems.empty")}</p>
    </div>
  );
}

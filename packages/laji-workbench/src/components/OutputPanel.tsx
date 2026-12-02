// Bottom panel: build / extension output stream (placeholder until wired to host channels).

import { useWorkbenchHost } from "../host";

export function OutputPanel() {
  const { t } = useWorkbenchHost();
  return (
    <div className="ed-panel-placeholder">
      <p className="muted">{t("panel.output.empty")}</p>
    </div>
  );
}

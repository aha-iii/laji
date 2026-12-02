import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo } from "@laji/client-core/shared/model";

import { buildApprovalHarnessModel } from "../approval-harness-model";
import { useT } from "../i18n";
import { HarnessStreamRow } from "./HarnessStreamRow";

interface PendingItem {
  runId: string;
  approval: ApprovalInfo;
}

interface Props {
  pending: PendingItem[];
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
}

/**
 * In-app toast when the window is not visible — same harness summary as the timeline block.
 * Native OS notifications remain in the desktop host; no Composer approval strip.
 */
export function ApprovalPendingToastStack({ pending, onApprove }: Props) {
  const t = useT();
  if (pending.length === 0) return null;

  const { runId, approval } = pending[0]!;
  const model = buildApprovalHarnessModel(approval, t);

  return (
    <div className="approval-toast-stack" aria-live="polite">
      <div className="approval-toast" role="alertdialog" aria-labelledby="approval-toast-title">
        <header className="approval-toast-head">
          <div className="approval-toast-app">
            <span className="approval-toast-mark" aria-hidden>
              L
            </span>
            <span className="approval-toast-appname" id="approval-toast-title">
              {t("approval.toastTitle")}
            </span>
          </div>
        </header>
        <div className="approval-toast-line activity-stream">
          <HarnessStreamRow model={model} shimmerName={false} className="approval-toast-harness-row" />
        </div>
        <footer className="approval-toast-foot">
          <button
            type="button"
            className="approval-toast-btn approval-toast-btn--ghost"
            onClick={() => onApprove(runId, approval.callId, "deny")}
          >
            {t("approval.reject")}
          </button>
          <button
            type="button"
            className="approval-toast-btn approval-toast-btn--primary"
            onClick={() => onApprove(runId, approval.callId, "allow")}
          >
            {t("approval.accept")}
          </button>
        </footer>
      </div>
    </div>
  );
}

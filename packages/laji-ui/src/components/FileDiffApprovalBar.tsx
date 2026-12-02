import type { ApprovalChoice } from "@laji/client-core/shared/messages";
import type { ApprovalInfo } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { HarnessDetailActions } from "./HarnessDetailActions";

interface Props {
  runId: string;
  approval: ApprovalInfo;
  onApprove(runId: string, callId: string, choice: ApprovalChoice): void;
}

/** Pending write approval — harness detail chips (accept / reject). */
export function FileDiffApprovalBar({ runId, approval, onApprove }: Props) {
  const t = useT();
  if (approval.decision !== "pending") return null;

  return (
    <HarnessDetailActions
      ariaLabel={t("approval.aria")}
      actions={[
        {
          key: "accept",
          label: t("approval.accept"),
          variant: "primary",
          onClick: () => onApprove(runId, approval.callId, "allow"),
        },
        {
          key: "reject",
          label: t("approval.reject"),
          variant: "danger",
          onClick: () => onApprove(runId, approval.callId, "deny"),
        },
      ]}
    />
  );
}

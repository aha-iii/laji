import type { ToolItem } from "@laji/client-core/shared/model";
import { parseUserDeclinedApprovalFromFailure } from "@laji/client-core/shared/tool-failure";

import type { MessageKey } from "./i18n";
import type { HarnessStreamModel } from "./harness-stream-kind";

export type HarnessApprovalMetaTone = NonNullable<HarnessStreamModel["metaTone"]>;

type TFn = (key: MessageKey) => string;

/** Write / Shell Harness 摘要行：审批 pending · 已同意 · 已拒绝。 */
export function harnessApprovalMeta(
  tool: ToolItem,
  opts: { pending: boolean; failed: boolean; running: boolean },
  t: TFn,
): Pick<HarnessStreamModel, "meta" | "metaTone"> {
  if (opts.pending) {
    return { meta: t("status.awaiting"), metaTone: "pending" };
  }
  const decision = tool.approval?.decision;
  const userDeclined =
    decision === "denied" ||
    (opts.failed && parseUserDeclinedApprovalFromFailure(tool.output));
  if (userDeclined) {
    return { meta: t("stream.harnessApprovalDenied"), metaTone: "denied" };
  }
  if (decision === "allowed" && opts.running) {
    return { meta: t("stream.harnessApprovalAllowed"), metaTone: "allowed" };
  }
  return {};
}

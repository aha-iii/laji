import type { ToolItem } from "@laji/client-core/shared/model";
import { parsePolicyDenyFromFailure } from "@laji/client-core/shared/tool-failure";

import type { MessageKey } from "./i18n";
import type { HarnessStreamModel } from "./harness-stream-kind";

type TFn = (key: MessageKey, params?: Record<string, string | number>) => string;

/** Write / Shell：策略硬拒绝 → 摘要 meta 与用户审批拒相同「已拒绝」，原因可点击查看。 */
export function harnessPolicyDenyMeta(
  tool: ToolItem,
  opts: { failed: boolean },
  t: TFn,
): Pick<HarnessStreamModel, "meta" | "metaTone" | "metaTitle" | "metaReasonClickable"> {
  if (!opts.failed) return {};
  const deny = parsePolicyDenyFromFailure(tool.output);
  if (!deny) return {};
  const hintKey: MessageKey =
    deny.kind === "sandbox_read_only"
      ? "stream.harnessPolicyDenyHintSandboxReadOnly"
      : deny.kind === "run_read_only_toolset"
        ? "stream.harnessPolicyDenyHintRunReadOnly"
        : "stream.harnessPolicyDenyHintGeneric";
  const metaTitle =
    deny.kind === "generic"
      ? t(hintKey, { detail: deny.reason })
      : t(hintKey);
  return {
    meta: t("stream.harnessApprovalDenied"),
    metaTone: "denied",
    metaTitle,
    metaReasonClickable: true,
  };
}

import type { ToolItem } from "@laji/client-core/shared/model";
import { parseRunTerminatedBeforeToolFinished } from "@laji/client-core/shared/tool-failure";

import type { MessageKey } from "./i18n";
import type { HarnessStreamModel } from "./harness-stream-kind";

type TFn = (key: MessageKey) => string;

/** Write / Shell summary when reducer closed an in-flight tool (`closeOpenItems`). */
export function harnessRunTerminatedToolMeta(
  tool: ToolItem,
  opts: { failed: boolean },
  t: TFn,
): Pick<HarnessStreamModel, "meta" | "metaTone" | "metaTitle" | "metaReasonClickable"> {
  if (!opts.failed) return {};
  const term = parseRunTerminatedBeforeToolFinished(tool.output);
  if (!term) return {};
  const meta =
    term === "cancelled" ? t("stream.harnessToolCancelled") : t("stream.harnessToolRunIncomplete");
  const hintKey: MessageKey =
    term === "cancelled"
      ? "stream.harnessRunTerminatedHintCancelled"
      : "stream.harnessRunTerminatedHintFailed";
  return {
    meta,
    metaTone: "cancelled",
    metaTitle: t(hintKey),
    metaReasonClickable: true,
  };
}

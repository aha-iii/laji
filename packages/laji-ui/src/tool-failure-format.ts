import { toolDisplayLabel, truncate } from "@laji/client-core/shared/args";
import {
  parsePatchRejectedFromFailure,
  parsePolicyDenyFromFailure,
  parseRunTerminatedBeforeToolFinished,
  parseUnknownToolFromFailure,
  parseUserDeclinedApprovalFromFailure,
  parseWriteGateRejectedFromFailure,
  stripToolFailureNoise,
} from "@laji/client-core/shared/tool-failure";

import type { StreamLineData } from "./activity-stream-group";
import type { MessageKey } from "./i18n";

type TFn = (key: MessageKey, params?: Record<string, string | number>) => string;

export interface ToolFailureDisplay {
  title: string;
  detail?: string;
  /** Full runtime output for tooltip / screen readers. */
  fullOutput: string;
  /** When true, StreamLineBody should not repeat output below the row. */
  inlineComplete: boolean;
}

export function formatToolFailureDisplay(output: string, toolName: string, t: TFn): ToolFailureDisplay {
  const fullOutput = output.trim();
  if (parseUserDeclinedApprovalFromFailure(fullOutput)) {
    return {
      title: t("stream.toolApprovalDeclined"),
      fullOutput,
      inlineComplete: true,
    };
  }
  if (parsePolicyDenyFromFailure(fullOutput)) {
    return {
      title: t("stream.harnessApprovalDenied"),
      fullOutput,
      inlineComplete: true,
    };
  }
  const unknownWire = parseUnknownToolFromFailure(fullOutput);
  if (unknownWire) {
    return {
      title: t("stream.toolUnknown", { tool: toolDisplayLabel(unknownWire, t) }),
      detail: t("stream.toolUnknownHint"),
      fullOutput,
      inlineComplete: true,
    };
  }
  const cleaned = stripToolFailureNoise(fullOutput);
  return {
    title: t("stream.toolCallFailed", { tool: toolDisplayLabel(toolName, t) }),
    detail: cleaned ? truncate(cleaned, 120) : undefined,
    fullOutput,
    inlineComplete: false,
  };
}

/**
 * Hide raw runtime output on failed rows that already tell the whole story.
 *
 * `patch rejected` 也在列（2026-10-10 口径）：整批 hunk 校验没过 ⇒ 一个文件都没写，行上只留文件名
 * 标红（`ui-styles.css` 的 `.harness-stream-row.failed .harness-stream-path`），不再有 chip / 浮层 /
 * 下面那行英文 wire。
 *
 * 写入门控退回（`rejected: …`：内容超限 / 根目录验证产物）同样在列（2026-10-11 口径）：写入块的 body
 * 已经用这次调用的 preview 把同一条原因渲染出来（`(will fail) …` / `(patch will fail) …`），块外那行
 * 英文 wire 只是复述。preview 缺失（旧 daemon / 解析不出参数）时那行保留，免得原因没处看。
 */
export function skipInlineFailureOutput(line: StreamLineData): boolean {
  if (line.kind !== "tool-plain" && line.kind !== "tool-write") return false;
  if (!line.failed || !line.tool.output.trim()) return false;
  if (parseUnknownToolFromFailure(line.tool.output) !== null) return true;
  if (parseUserDeclinedApprovalFromFailure(line.tool.output)) return true;
  if (parsePolicyDenyFromFailure(line.tool.output) !== null) return true;
  if (parsePatchRejectedFromFailure(line.tool.output)) return true;
  if (parseWriteGateRejectedFromFailure(line.tool.output) && previewStatesGateFailure(line)) return true;
  return parseRunTerminatedBeforeToolFinished(line.tool.output) !== null;
}

/** 写入块 body 里那行 preview 是否已经说明了门控退回的原因。 */
function previewStatesGateFailure(line: StreamLineData): boolean {
  if (line.kind !== "tool-write") return false;
  const preview = (line.tool.approval?.preview || line.tool.writePreview || "").trim();
  return /^\((?:patch )?will fail\)/i.test(preview);
}

export function showFailedToolArgDetail(summary: string, argumentsJson: string): boolean {
  const trimmed = summary.trim();
  if (!trimmed) return false;
  if (trimmed === argumentsJson.trim()) return false;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return false;
  return true;
}

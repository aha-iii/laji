import {
  mcpToolParts,
  summarizeArgs,
  timelineToolLabel,
  toolCategory,
  toolDisplayLabel,
  toolTargetPath,
} from "@laji/client-core/shared/args";
import type { ApprovalInfo } from "@laji/client-core/shared/model";

import type { HarnessStreamModel } from "./harness-stream-kind";
import type { MessageKey } from "./i18n";

function fileBaseName(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

/** Harness summary row for a pending tool approval (matches activity stream head). */
export function buildApprovalHarnessModel(
  approval: ApprovalInfo,
  t: (key: MessageKey) => string,
): HarnessStreamModel {
  const meta = t("status.awaiting");
  const live = true;
  const executing = true;
  const cat = toolCategory(approval.toolName);

  if (cat === "shell") {
    return {
      cat: "shell",
      tagLabel: "Shell",
      name: summarizeArgs(approval.toolName, approval.argumentsJson),
      meta,
      live,
      executing,
    };
  }

  if (cat === "write") {
    const path = toolTargetPath(approval.toolName, approval.argumentsJson);
    const file = path ? fileBaseName(path) : toolDisplayLabel(approval.toolName, t);
    return {
      cat: "write",
      tagLabel: "Write",
      verb: t("stream.editFile"),
      name: file,
      path: path || undefined,
      meta,
      live,
      executing,
    };
  }

  if (cat === "mcp") {
    const parts = mcpToolParts(approval.toolName);
    return {
      cat: "mcp",
      tagLabel: "MCP",
      /* 头部给 `server tool` 两段：只写工具短名（`look`）别人看不懂它在哪个 MCP 上做什么；
         完整线名 `mcp:<server>:<tool>` 仍留在 tooltip。 */
      verb: parts?.server || timelineToolLabel(approval.toolName),
      name: parts ? parts.tool : "",
      metaTitle: approval.toolName,
      meta,
      live,
      executing,
    };
  }

  return {
    cat: cat === "read" || cat === "search" ? cat : "tool",
    tagLabel: "Tool",
    name: summarizeArgs(approval.toolName, approval.argumentsJson) || toolDisplayLabel(approval.toolName, t),
    meta,
    live,
    executing,
  };
}

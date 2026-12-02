import type { SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import { subtaskDisplayTitle } from "@laji/client-core/shared/subagent-display";

import { parseSpawnSubagentArgs } from "./subagent-delegate-timeline";

const SUBTASK_HARNESS_BRIEF_MAX = 48;

function truncateBrief(text: string, max: number): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

/** One-line “干嘛的” for harness subtask rows — spawn `description` then task goal. */
export function subtaskHarnessBrief(
  item: SubagentItem,
  spawnTool: ToolItem | undefined,
  maxLen: number = SUBTASK_HARNESS_BRIEF_MAX,
): string {
  if (spawnTool?.argumentsJson) {
    const args = parseSpawnSubagentArgs(spawnTool.argumentsJson);
    const desc = args.description?.trim();
    if (desc) return truncateBrief(desc, maxLen);
  }
  const fromTask = subtaskDisplayTitle(item.task, maxLen);
  if (fromTask) return fromTask;
  const idHint = item.childRunId.slice(0, 8) || item.id.slice(0, 8);
  return idHint;
}

export function subtaskHarnessFullTitle(item: SubagentItem): string {
  return subtaskDisplayTitle(item.task);
}

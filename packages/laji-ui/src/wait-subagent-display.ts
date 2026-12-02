import { parseSpawnSubagentOutput } from "@laji/client-core/shared/reducer";
import type { RunItem, ToolItem } from "@laji/client-core/shared/model";
import { subtaskDisplayTitle } from "@laji/client-core/shared/subagent-display";
import { isSpawnSubagentToolName, parseSubagentControlChildRunId } from "@laji/client-core/shared/subagent-spawn";

import { parseSpawnSubagentArgs } from "./subagent-delegate-timeline";
import { expertIdDisplayName } from "./subagent-expert-mark";

const WAIT_HEADER_RE = /^\[sub-agent\s+(\S+)\s+\(([^)]+)\)\s+(\w+)\]\s*\n?([\s\S]*)$/;

export type WaitSubagentOutcome = "running" | "completed" | "timeout" | "failed" | "cancelled";

export interface WaitSubagentParsed {
  childRunId: string | null;
  statusToken: string;
  summary: string;
}

export interface WaitSubagentView {
  childRunId: string | null;
  targetName: string;
  outcome: WaitSubagentOutcome;
  summary: string;
}

/** Parse `[sub-agent <id> (<kind>) <Status>]` plus trailing summary. */
export function parseWaitSubagentOutput(output: string): WaitSubagentParsed {
  const trimmed = output.trim();
  const m = WAIT_HEADER_RE.exec(trimmed);
  if (!m) {
    return { childRunId: parseSpawnSubagentOutput(trimmed), statusToken: "", summary: trimmed };
  }
  return {
    childRunId: m[1]?.trim() || null,
    statusToken: m[3]?.trim() ?? "",
    summary: (m[4] ?? "").trim(),
  };
}

export function waitSubagentOutcome(tool: ToolItem): WaitSubagentOutcome {
  if (tool.state === "running") return "running";
  const parsed = parseWaitSubagentOutput(tool.output);
  const token = parsed.statusToken.toLowerCase();
  const body = `${parsed.statusToken} ${parsed.summary} ${tool.output}`.toLowerCase();
  if (token === "cancelled" || /\bcancelled\b/.test(body)) return "cancelled";
  if (token === "timeout" || /\btimeout\b/.test(body)) return "timeout";
  if (token === "failed" || tool.state === "failed") return "failed";
  if (token === "completed" || tool.state === "ok") return "completed";
  return "completed";
}

/** Prefer expert display name, then spawn description / task, then i18n fallback. */
export function resolveWaitSubagentTarget(
  tool: ToolItem,
  items: readonly RunItem[],
  fallback: string,
): { childRunId: string | null; targetName: string } {
  const fromArgs = parseSubagentControlChildRunId(tool.argumentsJson);
  const parsed = parseWaitSubagentOutput(tool.output);
  const childRunId = fromArgs ?? parsed.childRunId;
  if (!childRunId) return { childRunId: null, targetName: fallback };

  for (const item of items) {
    if (item.kind !== "tool" || !isSpawnSubagentToolName(item.toolName)) continue;
    const spawnedId = parseSpawnSubagentOutput(item.output);
    if (spawnedId !== childRunId) continue;
    const args = parseSpawnSubagentArgs(item.argumentsJson);
    const expert = args.agent?.trim();
    if (expert) return { childRunId, targetName: expertIdDisplayName(expert) };
    const desc = args.description?.trim();
    if (desc) return { childRunId, targetName: desc };
    const task = args.task?.trim();
    if (task) return { childRunId, targetName: subtaskDisplayTitle(task, 48) };
  }

  for (const item of items) {
    if (item.kind === "subagent" && item.childRunId === childRunId) {
      const fromTask = subtaskDisplayTitle(item.task, 48);
      if (fromTask) return { childRunId, targetName: fromTask };
    }
  }

  return { childRunId, targetName: fallback };
}

export function waitSubagentView(
  tool: ToolItem,
  items: readonly RunItem[],
  fallback: string,
): WaitSubagentView {
  const { childRunId, targetName } = resolveWaitSubagentTarget(tool, items, fallback);
  const parsed = parseWaitSubagentOutput(tool.output);
  return {
    childRunId,
    targetName,
    outcome: waitSubagentOutcome(tool),
    summary: parsed.summary,
  };
}

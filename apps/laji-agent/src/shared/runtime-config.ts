/** Upsert `[runtime]` subagent limits without touching other tables. */

import type { DesktopSettings } from "./settings";

type TomlValue = number | string | boolean;

/** 子任务预算的六项 `[runtime]` 键值（与桌面设置字段一一对应）。 */
export interface SubagentRuntimeBudget {
  turns: number;
  toolCalls: number;
  wallSeconds: number;
  outputTokens: number;
  depth: number;
  detachedPerParent: number;
}

/** 把桌面设置里的子任务预算映射到 `[runtime]` 键值。 */
export function subagentRuntimeBudget(s: DesktopSettings): SubagentRuntimeBudget {
  return {
    turns: s.subagentMaxTurns,
    toolCalls: s.subagentMaxToolCalls,
    wallSeconds: s.subagentMaxWallSeconds,
    outputTokens: s.subagentMaxOutputTokens,
    depth: s.maxSubagentDepth,
    detachedPerParent: s.maxDetachedSubagentsPerParent,
  };
}

/** Generic upsert of `key = value` pairs inside one `[table]`, preserving all other content. */
export function patchTomlTable(source: string, table: string, wanted: Record<string, TomlValue>): string {
  const nl = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source === "" ? [] : source.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const fmt = (v: TomlValue): string => (typeof v === "string" ? JSON.stringify(v) : String(v));
  const header = `[${table}]`;
  const entries = Object.entries(wanted);
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) {
    const block = [header, ...entries.map(([k, v]) => `${k} = ${fmt(v)}`)];
    const merged = source.trim() === "" ? block : [...lines, "", ...block];
    return merged.join(nl) + nl;
  }

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line !== undefined && /^\s*\[/.test(line)) {
      end = i;
      break;
    }
  }
  const updates = new Map(entries);
  const seen = new Set<string>();
  const section = lines.slice(start + 1, end).map((line) => {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=/);
    const key = match?.[1];
    if (key === undefined) return line;
    const value = updates.get(key);
    if (value === undefined) return line;
    seen.add(key);
    return `${key} = ${fmt(value)}`;
  });
  for (const [key, value] of entries) {
    if (!seen.has(key)) section.push(`${key} = ${fmt(value)}`);
  }
  return [...lines.slice(0, start + 1), ...section, ...lines.slice(end)].join(nl) + nl;
}

export function patchRuntimeBudget(source: string, budget: SubagentRuntimeBudget): string {
  return patchTomlTable(source, "runtime", {
    subagent_max_turns: budget.turns,
    subagent_max_tool_calls: budget.toolCalls,
    subagent_max_wall_seconds: budget.wallSeconds,
    subagent_max_output_tokens: budget.outputTokens,
    max_subagent_depth: budget.depth,
    max_detached_subagents_per_parent: budget.detachedPerParent,
  });
}

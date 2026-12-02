/** Tool names that spawn a sub-agent run; UI renders delegate blocks instead of raw tool rows. */
export const SPAWN_SUBAGENT_TOOL_NAMES = [
  "builtin:subagent",
  /** @deprecated use builtin:subagent with mode=sync */
  "builtin:spawn_subagent",
  /** @deprecated use builtin:subagent with mode=async */
  "builtin:async_subagent",
] as const;

/** Canonical spawn tool for new delegations. */
export const SUBAGENT_SPAWN_TOOL = "builtin:subagent" as const;

/** Parent-run plumbing for detached sub-agents — folded into delegate UI, not plain tool rows. */
export const SUBAGENT_CONTROL_TOOL_NAMES = [
  "builtin:wait_subagent",
  "builtin:list_subagents",
  "builtin:cancel_subagent",
  "builtin:suspend_subagent",
  "builtin:resume_subagent",
  "builtin:send_subagent",
] as const;

export type SpawnSubagentToolName = (typeof SPAWN_SUBAGENT_TOOL_NAMES)[number];
export type SubagentControlToolName = (typeof SUBAGENT_CONTROL_TOOL_NAMES)[number];

export function isSpawnSubagentToolName(toolName: string): toolName is SpawnSubagentToolName {
  return (SPAWN_SUBAGENT_TOOL_NAMES as readonly string[]).includes(toolName);
}

/** @deprecated use subagentSpawnExecutionMode with argumentsJson */
export function isAsyncSubagentSpawnTool(toolName: string): boolean {
  return subagentSpawnExecutionMode(toolName) === "async";
}

/** Resolve sync vs async from tool name (legacy aliases) and optional `mode` in spawn args. */
export function subagentSpawnExecutionMode(
  toolName: string,
  argumentsJson?: string,
): "sync" | "async" {
  if (toolName === "builtin:async_subagent") return "async";
  if (argumentsJson?.trim()) {
    try {
      const raw = JSON.parse(argumentsJson) as { mode?: string };
      const mode = raw.mode?.trim().toLowerCase();
      if (mode === "async") return "async";
      if (mode === "sync") return "sync";
    } catch {
      /* ignore */
    }
  }
  return "sync";
}

export function isSubagentControlToolName(toolName: string): toolName is SubagentControlToolName {
  return (SUBAGENT_CONTROL_TOOL_NAMES as readonly string[]).includes(toolName);
}

/**
 * Every delegated sub-agent run's user prompt starts with this marker
 * (daemon: `laji-subagent` spec.rs `build_user_prompt`). Lets the UI identify a
 * sub-agent child run even before its spawn tool row is bound in the parent timeline.
 */
export const SUBAGENT_HANDOFF_PROMPT_MARKER = "# Handoff pack";

export function isSubagentHandoffPrompt(prompt: string): boolean {
  return prompt.startsWith(SUBAGENT_HANDOFF_PROMPT_MARKER);
}

/** `child_run_id` from wait/cancel/suspend/resume/send subagent tool args. */
export function parseSubagentControlChildRunId(argumentsJson: string): string | null {
  try {
    const raw = JSON.parse(argumentsJson) as { child_run_id?: string };
    const id = raw.child_run_id?.trim();
    return id ? id : null;
  } catch {
    return null;
  }
}

/**
 * Run status bar — scenario derivation.
 *
 * Two backward passes, because "last item" lies during batched tool calls:
 *
 * 1. **Work in flight wins.** The model streams reasoning for the *next* call while
 *    earlier calls of the same batch still execute, and a compaction row can land in
 *    the same window. Scanning for the newest live tool / subagent first keeps the chip
 *    on 正在执行命令 / 正在探索代码 through the whole burst instead of flipping to
 *    思考中 the moment a reasoning delta arrives.
 *
 * 2. **Between steps.** With nothing running, the tail names the state: live reasoning
 *    is 思考中, a `reasoningFinished` tail means the think block closed and tool-call
 *    arguments are streaming (the stream renders this window as 「规划下一步…」, so the
 *    chip mirrors it instead of claiming 思考中), an assistant stream is 生成回复中,
 *    and a trailing `contextCompacted` is 正在整理上下文.
 *
 * Anything else (plan / questions / todos / finished tools …) is skipped and the scan
 * keeps walking backwards. When nothing maps, the model is between two steps, so
 * `nextStep` is the honest fallback; only an empty item list is `preparing`.
 *
 * The chip copy must never lie — see `run-status-quips.ts` for the playful layer that is
 * allowed to be decorative.
 */

import { toolCategory, toolShortName } from "@laji/client-core/shared/args";
import { isTerminalStatus } from "@laji/client-core/shared/events";
import type { RunItem } from "@laji-client-core/shared/model";

export type RunStatusScenario =
  | "preparing"
  | "thinking"
  | "nextStep"
  | "shell"
  | "explore"
  | "edit"
  | "websearch"
  | "tool"
  | "subagent"
  | "answer"
  | "compact";

/** Web tools read as 「联网搜索」, not as the local code explore they share a category with. */
const WEB_TOOL_SHORT_NAMES = new Set(["web_search", "web_fetch"]);

function scenarioForRunningTool(toolName: string): RunStatusScenario {
  const cat = toolCategory(toolName);
  if (cat === "shell") return "shell";
  if (cat === "write") return "edit";
  if (cat === "read") return "explore";
  if (cat === "search") return WEB_TOOL_SHORT_NAMES.has(toolShortName(toolName)) ? "websearch" : "explore";
  // mcp / other — a tool is a tool; the row above already carries the specifics.
  return "tool";
}

/** Pass 1: the newest tool call that is actually in flight (running or awaiting approval). */
function liveWorkScenario(items: readonly RunItem[]): RunStatusScenario | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === "tool") {
      if (item.state === "running" || item.state === "awaiting") {
        return scenarioForRunningTool(item.toolName);
      }
    } else if (item.kind === "subagent" && !isTerminalStatus(item.status)) {
      return "subagent";
    }
  }
  return null;
}

/** Pass 2: nothing is executing — name the state the tail of the stream is in. */
function tailScenario(items: readonly RunItem[]): RunStatusScenario {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;
    switch (item.kind) {
      case "reasoning":
        // Live think block (deltas still merging into it).
        return "thinking";
      case "reasoningFinished":
        // Think block closed, tool-call arguments streaming — 「规划下一步」.
        return "nextStep";
      case "assistant":
        return "answer";
      case "contextCompacted":
        return "compact";
      default:
        break;
    }
  }
  return items.length > 0 ? "nextStep" : "preparing";
}

export function deriveRunStatusScenario(items: readonly RunItem[]): RunStatusScenario {
  return liveWorkScenario(items) ?? tailScenario(items);
}

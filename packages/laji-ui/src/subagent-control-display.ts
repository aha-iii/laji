/** Subagent control tools (list / cancel / suspend / resume / send) — harness row data. */

import { subtaskDisplayTitle } from "@laji/client-core/shared/subagent-display";

import type { IconName } from "./components/Icon";
import type { MessageKey } from "./i18n";

export type SubagentControlAction = "list" | "cancel" | "suspend" | "resume" | "send";

const ACTION_BY_TOOL: Record<string, SubagentControlAction> = {
  "builtin:list_subagents": "list",
  "builtin:cancel_subagent": "cancel",
  "builtin:suspend_subagent": "suspend",
  "builtin:resume_subagent": "resume",
  "builtin:send_subagent": "send",
};

export function subagentControlAction(toolName: string): SubagentControlAction | null {
  return ACTION_BY_TOOL[toolName] ?? null;
}

/** 动作图标：列出 / 取消 / 暂停 / 恢复 / 发送。 */
export const SUBAGENT_CONTROL_ICON: Record<SubagentControlAction, IconName> = {
  list: "git",
  cancel: "stop",
  suspend: "clock",
  resume: "arrowRight",
  send: "send",
};

const VERB_KEYS: Record<
  SubagentControlAction,
  { done: MessageKey; live: MessageKey; failed: MessageKey }
> = {
  list: {
    done: "subagent.control.verb.list",
    live: "subagent.control.verb.list.live",
    failed: "subagent.control.verb.list.failed",
  },
  cancel: {
    done: "subagent.control.verb.cancel",
    live: "subagent.control.verb.cancel.live",
    failed: "subagent.control.verb.cancel.failed",
  },
  suspend: {
    done: "subagent.control.verb.suspend",
    live: "subagent.control.verb.suspend.live",
    failed: "subagent.control.verb.suspend.failed",
  },
  resume: {
    done: "subagent.control.verb.resume",
    live: "subagent.control.verb.resume.live",
    failed: "subagent.control.verb.resume.failed",
  },
  send: {
    done: "subagent.control.verb.send",
    live: "subagent.control.verb.send.live",
    failed: "subagent.control.verb.send.failed",
  },
};

/** 动作词：失败 → 失败态（发送失败）/ 运行中 → 进行时（正在发送）/ 否则完成态（已发送）。 */
export function subagentControlVerbKey(
  action: SubagentControlAction,
  live: boolean,
  failed = false,
): MessageKey {
  const keys = VERB_KEYS[action];
  if (failed) return keys.failed;
  return live ? keys.live : keys.done;
}

/** `send_subagent` 的 steer 正文（原样保留换行）。 */
export function parseSubagentControlMessage(argumentsJson: string): string {
  try {
    const raw = JSON.parse(argumentsJson) as { message?: string };
    return raw.message?.trim() ?? "";
  } catch {
    return "";
  }
}

export interface SubagentListEntry {
  childRunId: string;
  name: string;
  /** 状态文案 —— 只做图标 title，不占行内空间。 */
  statusKey: MessageKey;
  /** 图标色修饰（running / done / fail / awaiting）；空串走中性灰。 */
  statusMod: string;
  /** `null` = 运行中，用 spinner 代替图标。 */
  statusIcon: IconName | null;
}

/** Tool output: `- <child_run_id> [<kind>] <description> (<Status>, <mode>)`. */
const LIST_LINE_RE = /^-\s+(\S+)\s+\[([^\]]*)\]\s+([\s\S]*?)\s*\((\w+),\s*(\w+)\)\s*$/;

const STATUS_ICON: Record<string, { key: MessageKey; mod: string; icon: IconName | null }> = {
  pending: { key: "status.awaiting", mod: "awaiting", icon: "clock" },
  running: { key: "status.executing", mod: "running", icon: null },
  suspended: { key: "status.suspended", mod: "", icon: "pause" },
  completed: { key: "status.completed", mod: "done", icon: "check" },
  failed: { key: "status.failed", mod: "fail", icon: "x" },
  cancelled: { key: "status.cancelled", mod: "", icon: "ban" },
};

/** list_subagents 输出 → 子任务清单（名字 + 状态图标）。无匹配返回空数组。 */
export function parseSubagentListOutput(output: string): SubagentListEntry[] {
  const entries: SubagentListEntry[] = [];
  for (const line of output.split("\n")) {
    const m = LIST_LINE_RE.exec(line.trim());
    if (!m) continue;
    const childRunId = m[1] ?? "";
    if (!childRunId) continue;
    const description = (m[3] ?? "").trim();
    const status = (m[4] ?? "").trim().toLowerCase();
    const icon = STATUS_ICON[status];
    entries.push({
      childRunId,
      name: description ? subtaskDisplayTitle(description, 60) : childRunId,
      statusKey: icon?.key ?? "status.unknown",
      statusMod: icon?.mod ?? "",
      statusIcon: icon ? icon.icon : "clock",
    });
  }
  return entries;
}

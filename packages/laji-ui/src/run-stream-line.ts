import { summarizeArgs, toolCategory, toolDisplayLabel, toolShortName, toolTargetPath } from "@laji/client-core/shared/args";
import { parseUnknownToolFromFailure } from "@laji/client-core/shared/tool-failure";
import type { RunItem, RunView, SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import { parseSpawnSubagentOutput } from "@laji/client-core/shared/reducer";
import { isDaemonRestartedFailure } from "@laji/client-core/shared/run-continue";
import { subagentSpawnExecutionMode } from "@laji/client-core/shared/subagent-spawn";
import { subtaskDisplayTitle } from "@laji/client-core/shared/subagent-display";

import { buildStreamLines } from "./activity-stream-lines";
import type { MessageKey } from "./i18n";
import { deriveLiveRunActionFromItems, summarizeRunActivity } from "./run-activity";
import { exploreGroupTitle, exploreStepLabel, exploreStepPaths, parseGrepOutput } from "./stream-tool-labels";

const STREAM_MAX = 120;
const SUBTASK_STREAM_MAX = 72;

type TFn = (key: MessageKey, params?: Record<string, string | number>) => string;

function truncateOneLine(text: string, max: number = STREAM_MAX): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

function pathBasename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function formatToolLine(toolName: string, argumentsJson: string, t: TFn): string {
  /** 用户可见的一行：内置工具用 i18n 显示名（跟随设置语言），不写 `builtin:*` / 内部短名。 */
  const label = toolDisplayLabel(toolName, t);
  const path = toolTargetPath(toolName, argumentsJson);
  if (path) return `${label} ${pathBasename(path)}`;
  const args = summarizeArgs(toolName, argumentsJson);
  return args ? `${label} · ${args}` : label;
}

function i18nTn(t: TFn, key: string, n: number): string {
  const pluralKey = `${key}.${n === 1 ? "one" : "other"}` as MessageKey;
  return t(pluralKey, { n });
}

/** Multi-step explore/read runs — same headline as the folded FileExplore group. */
function completedExploreSummary(items: RunItem[], t: TFn): string | undefined {
  const activity = summarizeRunActivity({ items, changes: null } as RunView);
  const steps = activity.readPaths.length + activity.searchCount;
  if (steps < 2) return undefined;
  return exploreGroupTitle({
    readCount: activity.readPaths.length,
    searchCount: activity.searchCount,
    pathCount: activity.readPaths.length,
    stepCount: steps,
    hasWrite: activity.writePaths.length > 0,
    hasRead: activity.readPaths.length > 0,
    t: (key) => t(key as MessageKey),
    tn: (key, n) => i18nTn(t, key as MessageKey, n),
  });
}

/** Human-readable one-liner for a finished tool row (never raw grep/shell dumps). */
function formatCompletedToolSummary(tool: ToolItem, t: TFn): string | undefined {
  const lines = buildStreamLines([tool], Date.now(), null, (key, vars) => t(key as MessageKey, vars), (key, n) =>
    i18nTn(t, key as MessageKey, n),
  );
  const line = lines[0];
  if (!line) return formatToolLine(tool.toolName, tool.argumentsJson, t);

  let base: string;
  if (line.kind === "tool-write") {
    base = `${t("stream.editing")} ${pathBasename(line.path)}`;
  } else if (line.kind === "tool-plain" || line.kind === "tool-running") {
    base = exploreStepLabel(line, (key, vars) => t(key as MessageKey, vars)).replace(/`/g, "");
  } else if (line.kind === "tool-cmd") {
    base = line.detail;
  } else {
    base = formatToolLine(tool.toolName, tool.argumentsJson, t);
  }

  if (tool.state !== "ok") {
    const unknownWire = parseUnknownToolFromFailure(tool.output);
    if (unknownWire) {
      return t("stream.toolUnknown", { tool: toolDisplayLabel(unknownWire, t) });
    }
    return base;
  }

  const name = toolShortName(tool.toolName);
  if (name === "grep") {
    const hits = parseGrepOutput(tool.output);
    if (hits.length === 0) {
      if (/no matches/i.test(tool.output) || !tool.output.trim()) {
        return `${base} · ${t("subagent.stream.searchNoMatch")}`;
      }
      return base;
    }
    return `${base} · ${pathBasename(hits[hits.length - 1]!.path)}`;
  }

  if (line.kind === "tool-plain" || line.kind === "tool-running") {
    const paths = exploreStepPaths(line);
    if (paths.length > 0) {
      return `${base} · ${pathBasename(paths[0]!)}`;
    }
  }

  if (toolCategory(tool.toolName) === "shell") {
    const args = summarizeArgs(tool.toolName, tool.argumentsJson);
    return args ? `${base} · ${args}` : base;
  }

  return base;
}

function liveStreamFromItems(items: RunItem[], t: TFn): string | undefined {
  const action = deriveLiveRunActionFromItems(items, false, t);
  if (!action) {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.kind === "assistant" && item.text.trim()) {
        return truncateOneLine(item.text);
      }
    }
    return undefined;
  }
  const prefix = t(action.labelKey as MessageKey);
  if (action.detail) return truncateOneLine(`${prefix} · ${action.detail}`);
  if (action.path) return truncateOneLine(`${prefix} · ${pathBasename(action.path)}`);
  return prefix;
}

export type RunStreamLineOptions = {
  /** Delegate card: omit「已探索 N 文件 · M 搜索」aggregate; duration row carries completion. */
  skipExploreAggregate?: boolean;
};

function terminalStreamFromRun(run: RunView, t: TFn, opts?: RunStreamLineOptions): string | undefined {
  const { items, status, error } = run;
  if (status === "failed") {
    if (isDaemonRestartedFailure(error?.code, error?.message)) return t("run.error.daemonRestarted.title");
    if (error?.message) return truncateOneLine(error.message);
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.kind === "error") {
        // daemon 重启的收尾记录不是这一行的结论，原文不能当摘要上屏。
        if (isDaemonRestartedFailure(item.code, item.message)) continue;
        return truncateOneLine(item.message);
      }
      if (item.kind === "tool" && item.state === "failed") {
        const summary = formatCompletedToolSummary(item, t);
        if (summary) return truncateOneLine(summary);
      }
    }
    return t("subagent.stream.failed");
  }
  if (status === "cancelled") return t("subagent.stream.cancelled");
  if (status === "awaiting") {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item.kind === "tool" && (item.state === "awaiting" || item.approval?.decision === "pending")) {
        return truncateOneLine(`${t("subagent.stream.awaitingApproval")} · ${formatToolLine(item.toolName, item.argumentsJson, t)}`);
      }
    }
    return t("subagent.stream.awaitingApproval");
  }
  if (status === "completed" && !opts?.skipExploreAggregate) {
    const aggregate = completedExploreSummary(items, t);
    if (aggregate) return truncateOneLine(aggregate);
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "tool" && (item.state === "ok" || item.state === "failed")) {
      const summary = formatCompletedToolSummary(item, t);
      if (summary) return truncateOneLine(summary);
    }
    if (item.kind === "assistant" && item.text.trim()) {
      return truncateOneLine(item.text);
    }
  }
  return undefined;
}

/** Second-line stream summary for a run row (parallel multitask or child run). */
export function runStreamLine(run: RunView, t: TFn, opts?: RunStreamLineOptions): string | undefined {
  if (run.status === "executing" || run.status === "created") {
    return liveStreamFromItems(run.items, t);
  }
  if (run.status === "awaiting") {
    return terminalStreamFromRun(run, t, opts);
  }
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  if (terminal) return terminalStreamFromRun(run, t, opts);
  return liveStreamFromItems(run.items, t);
}

const DELEGATE_STREAM_OPTS: RunStreamLineOptions = { skipExploreAggregate: true };

function hasSubtaskChildBinding(item: SubagentItem, childRun: RunView | undefined, spawnTool?: ToolItem): boolean {
  if (childRun) return true;
  if (item.childRunId.trim()) return true;
  if (spawnTool && parseSpawnSubagentOutput(spawnTool.output)) return true;
  return false;
}

function spawnToolErrorLine(spawnTool: ToolItem | undefined, t: TFn): string | undefined {
  if (!spawnTool) return undefined;
  if (spawnTool.state === "failed") {
    const msg = spawnTool.output.trim();
    return msg ? truncateOneLine(msg, SUBTASK_STREAM_MAX) : t("subagent.stream.failed");
  }
  if (spawnTool.state === "ok" && !parseSpawnSubagentOutput(spawnTool.output)) {
    const msg = spawnTool.output.trim();
    if (msg && !msg.startsWith("[sub-agent")) {
      return truncateOneLine(msg, SUBTASK_STREAM_MAX);
    }
  }
  return undefined;
}

/**
 * Live second line for a delegated sub-agent.
 *
 * ⚠️ 内容门禁：镜像子 run 还没有任何 item 时**绝不能**给出具体动作。空 items 会让
 * `deriveLiveRunActionFromItems` 恒返回「规划下一步」，那是「有活动但没在跑工具」的推断，
 * 而不是「镜像压根没收到东西」——两者观感一致、含义相反。内容缺失时界面必须退到中性表述
 * （更不具体），而不是伪造一个看似精确的进行中动作（更假）。
 */
function subtaskCompactLiveStream(childRun: RunView, t: TFn): string | undefined {
  if (childRun.items.length === 0) {
    return childRun.mirrorDesynced ? t("subagent.stream.desynced") : t("subagent.stream.running");
  }
  if (childRun.mirrorDesynced) return t("subagent.stream.desynced");
  const action = deriveLiveRunActionFromItems(childRun.items, false, t);
  if (action) {
    const prefix = t(action.labelKey as MessageKey);
    if (action.detail) return truncateOneLine(`${prefix} · ${action.detail}`, SUBTASK_STREAM_MAX);
    if (action.path) return truncateOneLine(`${prefix} · ${pathBasename(action.path)}`, SUBTASK_STREAM_MAX);
    return prefix;
  }
  return t("subagent.stream.running");
}

/** Second-line stream summary for a delegated sub-agent row. */
export function subtaskStreamLine(
  item: SubagentItem,
  childRun: RunView | undefined,
  t: TFn,
  spawnTool?: ToolItem,
): string | undefined {
  if (childRun) {
    if (childRun.status === "executing" || childRun.status === "created") {
      return subtaskCompactLiveStream(childRun, t);
    }
    const fromRun = runStreamLine(childRun, t, DELEGATE_STREAM_OPTS);
    if (fromRun) return truncateOneLine(fromRun, SUBTASK_STREAM_MAX);
    if (childRun.status === "executing" || childRun.status === "created") {
      const mode = subagentSpawnExecutionMode(
        spawnTool?.toolName ?? "builtin:subagent",
        spawnTool?.argumentsJson,
      );
      if (mode === "async") return t("subagent.stream.asyncRunning");
      if (mode === "sync" && spawnTool?.state === "running") return t("subagent.stream.syncWaiting");
      return t("live.waitingModel");
    }
  }
  const spawnErr = spawnToolErrorLine(spawnTool, t);
  if (spawnErr && (item.status === "failed" || spawnTool?.state === "failed")) {
    return spawnErr;
  }

  if (item.status === "executing" || item.status === "created") {
    const mode = subagentSpawnExecutionMode(
      spawnTool?.toolName ?? "builtin:subagent",
      spawnTool?.argumentsJson,
    );
    // Sync spawn blocks the parent for the whole child run — never show「启动」during that window.
    if (mode === "sync" && spawnTool?.state === "running") {
      return t("subagent.stream.syncWaiting");
    }
    if (!hasSubtaskChildBinding(item, childRun, spawnTool)) {
      if (spawnTool?.state === "running" && mode === "async") {
        return t("subagent.stream.dispatching");
      }
      return t("subagent.stream.spawning");
    }
    if (mode === "async") {
      return t("subagent.stream.asyncRunning");
    }
    return t("live.waitingModel");
  }
  if (item.status === "failed") return spawnErr ?? t("subagent.stream.failed");
  if (item.status === "cancelled") return t("subagent.stream.cancelled");
  if (item.status === "awaiting") return t("subagent.stream.awaitingApproval");
  if (item.status === "completed") {
    const handoff = childRun ? runStreamLine(childRun, t, DELEGATE_STREAM_OPTS) : undefined;
    if (handoff) return truncateOneLine(handoff, SUBTASK_STREAM_MAX);
    return undefined;
  }
  return undefined;
}

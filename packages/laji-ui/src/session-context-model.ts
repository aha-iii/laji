import type { RunView, SubagentItem, ToolItem } from "@laji/client-core/shared/model";
import { isTerminalStatus, type RunStatus } from "@laji/client-core/shared/events";
import { toolCategory } from "@laji/client-core/shared/args";
import { partitionExplicitPathsForDisplay } from "@laji/client-core/shared/prompt";
import { subagentSpawnExecutionMode } from "@laji/client-core/shared/subagent-spawn";

import {
  isSpawnSubagentTool,
  isSubagentRunning,
  parseSpawnSubagentArgs,
  resolveSpawnToolForDelegateRow,
} from "./subagent-delegate-timeline";

/** 产物面板底部那三块「这一轮之外」的东西：用户上传的资源、委派出去的子智能体、还在后台跑的任务。 */
export interface SessionResource {
  /** 工作区相对路径（与 `run.explicitPaths` 同一套写法）。 */
  path: string;
  name: string;
  /** `assets/img.png` → `assets/`；根目录下为空串。 */
  dir: string;
  /** 最后一次引用它的那一轮：会话切到「这一轮」时用来过滤。 */
  runId: string;
}

export interface SessionSubagent {
  key: string;
  parentRunId: string;
  childRunId: string;
  /** 委派时写的短标签，缺了退回任务正文首行。 */
  title: string;
  kind: string;
  status: RunStatus;
  mode: "sync" | "async";
  live: boolean;
}

export interface SessionBackgroundTask {
  key: string;
  kind: "subagent" | "shell";
  runId: string;
  title: string;
  /** 命令 / 子任务类型这类次级说明，允许为空。 */
  detail: string;
  live: boolean;
}

const SHELL_BACKGROUND_MARK = "(moved to background";

function baseName(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut >= 0 ? path.slice(cut + 1) : path;
}

function parentDir(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut >= 0 ? path.slice(0, cut + 1) : "";
}

/** 任务正文可能是一整段提示词：只留首行，再截到能塞进一行的长度。 */
export function subagentTitleOf(task: string, limit = 48): string {
  const firstLine = task.split("\n").find((line) => line.trim().length > 0) ?? "";
  const text = firstLine.trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** 用户亲手带进会话的文件（图片、粘贴的截图、@ 过的路径），按最近一次出现排序去重。 */
export function collectSessionResources(runs: readonly RunView[]): SessionResource[] {
  const byPath = new Map<string, SessionResource>();
  for (const run of runs) {
    const { filePaths } = partitionExplicitPathsForDisplay(run.explicitPaths ?? []);
    for (const path of filePaths) {
      // 同一个文件在会话里再次出现时跟着最新那一轮走，列表里不留两份。
      byPath.delete(path);
      byPath.set(path, { path, name: baseName(path), dir: parentDir(path), runId: run.runId });
    }
  }
  return [...byPath.values()].reverse();
}

function subagentsOfRun(run: RunView): SessionSubagent[] {
  const spawnTools = (run.items ?? []).filter(isSpawnSubagentTool) as ToolItem[];
  const items = (run.items ?? []).filter((item): item is SubagentItem => item.kind === "subagent");
  return items.map((item, index) => {
    const spawnTool = resolveSpawnToolForDelegateRow(item, spawnTools, index);
    const args = spawnTool?.argumentsJson ? parseSpawnSubagentArgs(spawnTool.argumentsJson) : undefined;
    return {
      key: `${run.runId}:${item.id}`,
      parentRunId: run.runId,
      childRunId: item.childRunId,
      title: subagentTitleOf(args?.description?.trim() || args?.task?.trim() || item.task),
      kind: item.subagentKind,
      status: item.status,
      // 旧事件不带 `mode`：老工具只有同步语义，异步只认显式声明。
      mode: spawnTool ? subagentSpawnExecutionMode(spawnTool.toolName, spawnTool.argumentsJson) : "sync",
      live: isSubagentRunning(item.status),
    };
  });
}

/** 会话里委派过的子智能体，最近一轮在前。 */
export function collectSessionSubagents(runs: readonly RunView[]): SessionSubagent[] {
  const out: SessionSubagent[] = [];
  for (const run of runs) out.push(...subagentsOfRun(run));
  return out.reverse();
}

function shellCommandOf(item: ToolItem): string {
  try {
    const args = JSON.parse(item.argumentsJson || "{}") as { command?: unknown; description?: unknown };
    if (typeof args.command === "string") return args.command.trim();
    if (typeof args.description === "string") return args.description.trim();
  } catch {
    // argumentsJson 还在流式输出时解析不了：标题退回工具名，别为了标题把整块列表搞崩。
  }
  return "";
}

/** 仍在后台跑的东西：异步子智能体 + 被 `run_terminal` 转进后台的命令。 */
export function collectSessionBackgroundTasks(runs: readonly RunView[]): SessionBackgroundTask[] {
  const subagents: SessionBackgroundTask[] = collectSessionSubagents(runs)
    .filter((row) => row.mode === "async" && row.live)
    .map((row) => ({
      key: `bg:${row.key}`,
      kind: "subagent",
      runId: row.parentRunId,
      title: row.title,
      detail: row.kind,
      live: true,
    }));

  const shells: SessionBackgroundTask[] = [];
  for (const run of runs) {
    // 转后台的命令跟 run 的生死无关：run 收尾了进程照样在跑，所以这里不看 run 状态。
    for (const item of run.items ?? []) {
      if (item.kind !== "tool") continue;
      // 标记只是输出里的一个字面串：读到这段源码（或 grep 这个字面量）时，同一条输出也会带上它，
      // 于是「后台任务」里冒出一个 builtin:read_file。能转后台的只有终端命令。
      if (toolCategory(item.toolName) !== "shell") continue;
      if (!item.output.includes(SHELL_BACKGROUND_MARK)) continue;
      const command = shellCommandOf(item);
      // 拿不到命令就不占一行：光一个工具名既说不清在跑什么，也指不到哪去。
      if (!command) continue;
      shells.push({
        key: `bg:${run.runId}:${item.id}`,
        kind: "shell",
        runId: run.runId,
        title: subagentTitleOf(command),
        detail: command,
        live: !isTerminalStatus(run.status),
      });
    }
  }

  return [...subagents, ...shells.reverse()];
}
